/**
 * Event-scoped cloud synchronization.
 *
 * Every competition is independent: selecting another event never deletes the
 * previous one, writes are serialized per event id, and durable tombstones
 * prevent an old tab/offline snapshot from recreating a deleted competition.
 */

import type { RealtimeChannel } from '@supabase/supabase-js';
import { create } from 'zustand';
import { supabase } from '@/lib/supabase';
import type { VersionedEventState } from '@/logic/americanoV2/types';
import { isAmericanoEventV2 } from '@/logic/americanoV2/types';
import { isAmericanoEventV3 } from '@/logic/eventVersions';
import { deleteAmericanoEventV2, saveAmericanoEventV2 } from '@/lib/americanoV2';
import { saveAmericanoEventV3 } from '@/lib/americanoV3';
import { newId } from '@/logic/idGen';
import { parseEventState } from '@/utils/eventSchema';
import { useEventCatalogStore } from './eventCatalog';
import {
  listLocalEventRecords,
  type EventCatalogRecord,
} from './eventRepository';
import {
  applyExternalEventToActiveFacade,
  flushEventCatalogPersistence,
  isApplyingCatalogEvent,
  removeEventFromLocalCatalog,
  saveEventToLocalCatalog,
  useEventStore,
} from './eventStore';

const PUSH_DEBOUNCE_MS = 1_000;
const FLUSH_TIMEOUT_MS = 4_000;
const META_KEY_PREFIX = 'koc-cloud-sync-v3:';
const LOCAL_MUTATION_KEY_PREFIX = 'koc-local-mutation-v3:';
const LEGACY_META_KEY_PREFIX = 'koc-cloud-sync-v2:';
const LEGACY_MUTATION_KEY_PREFIX = 'koc-local-mutation-v2:';
const LAST_USER_KEY = 'koc-last-cloud-user-v1';
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 60_000;

type Stop = () => void;

interface DirtyMarker {
  fingerprint: string;
  changedAt: number;
  /** Frozen when a draft first diverges from an acknowledged legacy version. */
  baseRevision?: string;
  lineageId?: string;
}

interface LegacySaveAttempt {
  requestId: string;
  baseRevision: string;
  /** Exact JSON payload survives an ambiguous timeout and subsequent edits. */
  fingerprint: string;
  lineageId?: string;
}

export interface CloudConflict {
  eventId: string;
  name: string;
  message: string;
  deleted: boolean;
  localFingerprint: string;
  recoveryId?: string;
}

interface TombstoneMarker {
  deletedAt: number;
  pending: boolean;
  protocolVersion?: 2;
  baseRevision?: string;
}

interface MutationLedger {
  dirtyById: Record<string, DirtyMarker>;
  tombstonesById: Record<string, TombstoneMarker>;
}

interface SyncMeta extends MutationLedger {
  remoteUpdatedAtById: Record<string, number>;
  legacyRevisionsById: Record<string, string>;
  attemptsById: Record<string, LegacySaveAttempt>;
  conflictsById: Record<string, CloudConflict>;
}

interface Session {
  userId: string;
  channel: RealtimeChannel | null;
  unsubStore: Stop;
  pushTimers: Map<string, ReturnType<typeof setTimeout>>;
  dirtySnapshots: Map<string, VersionedEventState>;
  pendingById: Map<string, Promise<void>>;
  meta: SyncMeta;
  bootstrap: Promise<void>;
  lastError: string | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retryCount: number;
  reconnecting: Promise<void> | null;
  stopRecoveryListeners: Stop;
  bootstrapComplete: boolean;
}

export type CloudSyncPhase = 'local' | 'syncing' | 'pending' | 'synced' | 'error';
interface CloudSyncStatusState {
  phase: CloudSyncPhase;
  syncedAt: number | null;
  pendingEventIds: string[];
  error: string | null;
  conflicts: CloudConflict[];
}
export const useCloudSyncStatus = create<CloudSyncStatusState>(() => ({
  phase: 'local', syncedAt: null, pendingEventIds: [], error: null, conflicts: [],
}));

function publishStatus(session: Session | null, phase?: CloudSyncPhase, error?: string | null) {
  if (!session || active !== session) {
    if (session) return; // A late stopped-session completion must not hide active errors.
    useCloudSyncStatus.setState({ phase: 'local', pendingEventIds: [], error: null, conflicts: [] });
    return;
  }
  const pendingEventIds = Array.from(new Set([
    ...Object.keys(session.meta.dirtyById),
    ...Object.entries(session.meta.tombstonesById).filter(([, marker]) => marker.pending).map(([id]) => id),
    ...Object.keys(session.meta.conflictsById),
  ])).sort();
  const conflictMessage = Object.values(session.meta.conflictsById)[0]?.message;
  const nextPhase = conflictMessage ? 'error' : phase ?? (session.lastError ? 'error' : pendingEventIds.length ? 'pending' : 'synced');
  useCloudSyncStatus.setState((current) => ({
    phase: nextPhase,
    pendingEventIds,
    error: conflictMessage ?? (error === undefined ? session.lastError : error),
    conflicts: Object.values(session.meta.conflictsById),
    syncedAt: nextPhase === 'synced' ? Date.now() : current.syncedAt,
  }));
}

export interface CloudSyncFlushResult {
  ok: boolean;
  pendingEventIds: string[];
  error?: string;
}

interface CloudEventRow {
  id: string;
  state: VersionedEventState | null;
  updated_at: string;
  revision?: string | number;
}

interface CloudTombstoneRow {
  event_id: string;
  deleted_at: string;
}

let active: Session | null = null;

// These chains intentionally survive auth/route restarts in this page. A late
// write and a later deletion for the same UUID can therefore never overtake
// one another. Unrelated competitions remain parallel.
const remoteQueues = new Map<string, Promise<void>>();

// Zustand notifies subscribers synchronously. This guard prevents trusted
// cloud/cross-tab applications from being interpreted as fresh local edits by
// either this module or the broadcast hook.
const applyingExternalIds = new Set<string>();
let applyingExternalNull = false;

export function startCloudSync(userId: string): Stop {
  if (!supabase) return () => undefined;
  if (active?.userId === userId) {
    const existing = active;
    return () => {
      if (active === existing) stopCloudSync();
    };
  }
  if (active) stopCloudSync();

  const session: Session = {
    userId,
    channel: null,
    unsubStore: () => undefined,
    pushTimers: new Map(),
    dirtySnapshots: new Map(),
    pendingById: new Map(),
    meta: readSyncMeta(userId),
    bootstrap: Promise.resolve(),
    lastError: null,
    retryTimer: null,
    retryCount: 0,
    reconnecting: null,
    stopRecoveryListeners: () => undefined,
    bootstrapComplete: false,
  };
  active = session;
  publishStatus(session, 'syncing', null);

  adoptLocalMutationLedger(session);
  writeLastUserId(userId);

  session.unsubStore = useEventStore.subscribe((state, previous) => {
    if (active !== session || state.event === previous.event) return;
    if (isApplyingCatalogEvent()) return;
    const next = state.event;
    const before = previous.event;
    if (next && applyingExternalIds.has(next.id)) return;
    if (!next && applyingExternalNull) return;

    if (!next) {
      // Legacy reset/cancel flows still mean "delete this event", but the
      // operation is exact-id only. Selecting another event never enters this
      // branch and never removes the previous competition.
      if (before) markLocalEventDeleted(before.id);
      return;
    }

    recordDirty(session, next);
  });

  session.channel = supabase
    .channel(`event-catalog-${userId}`)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'events',
        filter: `user_id=eq.${userId}`,
      },
      (payload) => {
        if (active !== session) return;
        if (payload.eventType === 'DELETE') {
          // Compatibility with projects that have not installed soft
          // tombstones yet. This is still scoped to the UUID in the payload.
          const eventId = (payload.old as { id?: unknown } | null)?.id;
          if (typeof eventId === 'string') {
            observeRemote(session, applyRemoteDeletion(session, eventId, Date.now(), false));
          }
          return;
        }
        const row = payload.new as Partial<CloudEventRow> | null;
        if (!row || typeof row.id !== 'string' || !row.state) return;
        observeRemote(session, applyRemoteUpsert(
          session,
          row.state,
          parseTimestamp(row.updated_at),
          parseRevision(row.revision),
        ));
      },
    )
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'event_tombstones',
        filter: `user_id=eq.${userId}`,
      },
      (payload) => {
        if (active !== session || payload.eventType === 'DELETE') return;
        const row = payload.new as Partial<CloudTombstoneRow> | null;
        if (!row || typeof row.event_id !== 'string') return;
        observeRemote(session, applyRemoteDeletion(
          session,
          row.event_id,
          parseTimestamp(row.deleted_at),
          false,
        ));
      },
    )
    .subscribe((status) => {
      if (active !== session) return;
      if (status === 'SUBSCRIBED' && session.bootstrapComplete) void recoverSession(session);
      if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') scheduleRecovery(session);
    });

  const onOnline = () => { void recoverSession(session); };
  const onForeground = () => { if (!document.hidden) void recoverSession(session); };
  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onForeground);
  session.stopRecoveryListeners = () => {
    window.removeEventListener('online', onOnline);
    document.removeEventListener('visibilitychange', onForeground);
  };

  session.bootstrap = bootstrapSession(session)
    .catch((error) => {
      session.lastError = errorMessage(error);
      if (isRetryableError(error)) scheduleRecovery(session);
      console.warn('[cloudSync] initial catalog sync failed:', errorMessage(error));
    })
    .then(() => resumePendingSessionMutations(session))
    .catch((error) => {
      session.lastError = errorMessage(error);
      console.warn('[cloudSync] pending mutation recovery failed:', errorMessage(error));
    })
    .finally(() => {
      session.bootstrapComplete = true;
      publishStatus(session);
    });

  return () => {
    if (active === session) stopCloudSync();
  };
}

export function stopCloudSync(): void {
  if (!active) return;
  const session = active;
  active = null;
  publishStatus(null);
  void session.channel?.unsubscribe();
  session.unsubStore();
  cancelAllPendingPushes(session);
  session.stopRecoveryListeners();
  if (session.retryTimer) clearTimeout(session.retryTimer);
}

function scheduleRecovery(session: Session): void {
  if (active !== session || session.retryTimer) return;
  const delay = Math.min(RETRY_BASE_MS * 2 ** Math.min(session.retryCount++, 5), RETRY_MAX_MS);
  session.retryTimer = setTimeout(() => {
    session.retryTimer = null;
    void recoverSession(session);
  }, delay);
}

function observeRemote(session: Session, operation: Promise<void>): void {
  void operation.catch((error) => {
    if (active !== session) return;
    session.lastError = errorMessage(error);
    publishStatus(session, 'error');
    if (isRetryableError(error)) scheduleRecovery(session);
  });
}

async function recoverSession(session: Session): Promise<void> {
  if (active !== session) return;
  if (session.reconnecting) return session.reconnecting;
  if (session.retryTimer) clearTimeout(session.retryTimer);
  session.retryTimer = null;
  const recovery = (async () => {
    await session.bootstrap;
    if (active !== session) return;
    // A fresh read catches changes missed while a display was disconnected.
    await bootstrapSession(session);
    await resumePendingSessionMutations(session);
    if (active !== session) return;
    session.retryCount = 0;
    session.lastError = Object.values(session.meta.conflictsById)[0]?.message ?? null;
  })().catch((error) => {
    if (active !== session) return;
    session.lastError = errorMessage(error);
    if (isRetryableError(error)) scheduleRecovery(session);
  }).finally(() => {
    session.reconnecting = null;
    publishStatus(session);
  });
  session.reconnecting = recovery;
  return recovery;
}

/** Explicit reconnect control. Conflicted drafts remain paused for review. */
export async function retryCloudSync(): Promise<CloudSyncFlushResult> {
  try {
    if (active) await waitWithTimeout(recoverSession(active), FLUSH_TIMEOUT_MS);
  } catch (error) {
    return { ok: false, pendingEventIds: useCloudSyncStatus.getState().pendingEventIds, error: errorMessage(error) };
  }
  return flushCloudSync();
}

export function getCloudSyncDraft(eventId: string): VersionedEventState | null {
  const session = active;
  if (!session) return null;
  const snapshot = session.dirtySnapshots.get(eventId);
  if (snapshot) return cloneEvent(snapshot);
  const raw = session.meta.conflictsById[eventId]?.localFingerprint ?? session.meta.dirtyById[eventId]?.fingerprint;
  try { return raw ? parseEventState(JSON.parse(raw)) : null; } catch { return null; }
}

async function archiveConflictDraft(session: Session, eventId: string): Promise<string> {
  const conflict = session.meta.conflictsById[eventId];
  if (conflict?.recoveryId) return conflict.recoveryId;
  const draft = getCloudSyncDraft(eventId);
  if (!draft) throw new Error('The local draft is unavailable. Export the event before continuing.');
  const recovery = cloneEvent(draft);
  recovery.id = newId();
  recovery.name = `${draft.name} (local recovery)`;
  recovery.createdAt = Date.now();
  if (isAmericanoEventV2(recovery) || isAmericanoEventV3(recovery)) recovery.revision = '0';
  delete recovery.settings.publishedSignupId;
  delete recovery.settings.publishedStartsAt;
  delete recovery.settings.publishedEndsAt;
  delete recovery.settings.publishedSignupOpen;
  delete recovery.settings.publishedCancelledAt;
  delete recovery.settings.ignoredAutoSignupPairKeys;
  delete recovery.settings.ignoredAutoSignupRegistrationIds;
  for (const team of recovery.teams) { delete team.signupPairKey; delete team.signupRegistrationId; }
  if (isAmericanoEventV2(recovery) || isAmericanoEventV3(recovery)) {
    for (const participant of recovery.participants) delete participant.signupRegistrationId;
  }
  const saved = await saveEventToLocalCatalog(recovery, { archivedAt: Date.now(), makeActive: false });
  if (!saved || active !== session) throw new Error('The account changed before the local recovery copy was saved.');
  if (conflict && conflict.localFingerprint === eventFingerprint(draft)) conflict.recoveryId = recovery.id;
  writeSyncMeta(session.userId, session.meta);
  return recovery.id;
}

/** Never discard a conflicting body. Archive a separate local copy first. */
export async function resolveCloudSyncConflict(eventId: string): Promise<string> {
  const session = active;
  if (!session || !supabase || !session.meta.conflictsById[eventId]) throw new Error('This sync conflict is no longer available.');
  cancelPendingPush(session, eventId);
  await session.pendingById.get(eventId);
  const draft = getCloudSyncDraft(eventId);
  if (!draft) throw new Error('The local draft is unavailable. Export the event before continuing.');
  const localFingerprint = eventFingerprint(draft);
  const recoveryId = await archiveConflictDraft(session, eventId);
  if (active !== session) throw new Error('The signed-in account changed.');
  const { data, error } = await supabase.from('events').select('id, state, updated_at, revision')
    .eq('user_id', session.userId).order('updated_at', { ascending: false });
  if (error) throw error;
  const latestDraft = getCloudSyncDraft(eventId);
  if (active !== session || !latestDraft || eventFingerprint(latestDraft) !== localFingerprint) {
    throw new Error('The local draft changed during recovery. Review its latest changes and try again.');
  }
  const row = (data as CloudEventRow[] | null)?.find((candidate) => candidate.id === eventId);
  if (row?.state && !session.meta.tombstonesById[eventId]) {
    const event = parseEventState(row.state);
    const revision = parseRevision(row.revision);
    if (isLegacySnapshot(event) && revision === undefined) throw new Error('The cloud event has no server revision. Update the server before continuing.');
    const saved = await saveEventToLocalCatalog(event, { updatedAt: parseTimestamp(row.updated_at), makeActive: false });
    if (!saved || active !== session) throw new Error('The cloud event could not be loaded. The recovery copy is kept.');
    const draftAfterWrite = getCloudSyncDraft(eventId);
    if (!draftAfterWrite || eventFingerprint(draftAfterWrite) !== localFingerprint) {
      throw new Error('The local draft changed during recovery. Its latest changes are kept. Review them and try again.');
    }
    clearDirtyEvent(session, eventId);
    delete session.meta.conflictsById[eventId];
    if (revision !== undefined && isLegacySnapshot(event)) session.meta.legacyRevisionsById[eventId] = revision;
    session.meta.remoteUpdatedAtById[eventId] = parseTimestamp(row.updated_at);
    if (currentEventWithId(eventId)) setExternalActiveEvent(event);
  } else {
    await applyRemoteDeletion(session, eventId, Date.now(), false);
    clearDirtyEvent(session, eventId);
    delete session.meta.conflictsById[eventId];
  }
  session.lastError = Object.values(session.meta.conflictsById)[0]?.message ?? null;
  writeSyncMeta(session.userId, session.meta);
  publishStatus(session);
  return recoveryId;
}

/** Mark one competition for durable deletion; no other id is touched. */
export function markLocalEventDeleted(eventId: string): boolean {
  if (!eventId) return false;
  const userId = active?.userId ?? readLastUserId();
  const ledger = readLocalMutationLedger(userId);
  delete ledger.dirtyById[eventId];
  const current = currentEventWithId(eventId);
  const versioned = current && (isAmericanoEventV2(current) || isAmericanoEventV3(current)) ? current : null;
  ledger.tombstonesById[eventId] = {
    deletedAt: Math.max(Date.now(), ledger.tombstonesById[eventId]?.deletedAt ?? 0),
    pending: true,
    ...(versioned ? { protocolVersion: 2 as const, baseRevision: versioned.revision } : {}),
  };
  writeLocalMutationLedger(userId, ledger);

  const session = active;
  if (session && session.userId === userId) {
    cancelPendingPush(session, eventId);
    session.dirtySnapshots.delete(eventId);
    delete session.meta.dirtyById[eventId];
    delete session.meta.attemptsById[eventId];
    delete session.meta.conflictsById[eventId];
    session.meta.tombstonesById[eventId] = ledger.tombstonesById[eventId];
    writeSyncMeta(session.userId, session.meta);
    void queueDelete(session, eventId);
  }
  return true;
}

/**
 * UI-callable exact-ID cloud deletion. The caller removes the same id from the
 * local catalog through eventStore.deleteLocalEvent; this owns the remote RPC.
 */
export async function deleteCloudEvent(eventId: string): Promise<void> {
  if (!markLocalEventDeleted(eventId)) return;
  const session = active;
  if (!session) return;
  await session.bootstrap.catch(() => undefined);
  await queueDelete(session, eventId);
}

/** Best-effort bounded save of every dirty event before sign-out/SW reload. */
export async function flushCloudSync(): Promise<CloudSyncFlushResult> {
  const session = active;
  let flushError: string | null = null;
  if (session) cancelAllPendingPushes(session);
  const work = (async () => {
    await flushEventCatalogPersistence();
    if (!supabase || !session || active !== session) return;
    await session.bootstrap.catch(() => undefined);
    if (active !== session) return;

    // Recovery after bootstrap can schedule debounced work. Convert every
    // remaining marker into an immediate bounded flush below.
    cancelAllPendingPushes(session);
    adoptLocalMutationLedger(session);
    const localRecords = await safeListLocalRecords();
    const localById = new Map(localRecords.map((record) => [record.id, record.state]));
    const current = useEventStore.getState().event;
    if (current) localById.set(current.id, current);

    const pending: Promise<void>[] = [];
    for (const [eventId, marker] of Object.entries(session.meta.tombstonesById)) {
      if (marker.pending) pending.push(queueDelete(session, eventId));
    }
    for (const eventId of Object.keys(session.meta.dirtyById)) {
      if (session.meta.tombstonesById[eventId] || session.meta.conflictsById[eventId]) continue;
      const snapshot = session.dirtySnapshots.get(eventId) ?? localById.get(eventId);
      if (snapshot) pending.push(queuePush(session, snapshot));
    }
    await Promise.all(pending);
  })();
  try {
    await waitWithTimeout(work, FLUSH_TIMEOUT_MS);
  } catch (error) {
    flushError = errorMessage(error);
    if (session) session.lastError = errorMessage(error);
    console.warn('[cloudSync] flush failed:', errorMessage(error));
  }
  if (!session) return { ok: !flushError, pendingEventIds: [], ...(flushError ? { error: flushError } : {}) };
  if (active !== session) return { ok: false, pendingEventIds: Object.keys(session.meta.dirtyById), error: 'The signed-in account changed while saving.' };
  publishStatus(session);
  const state = useCloudSyncStatus.getState();
  return {
    ok: state.pendingEventIds.length === 0 && state.phase !== 'error',
    pendingEventIds: state.pendingEventIds,
    ...(state.error ? { error: state.error } : {}),
  };
}

/** Explicit alias used by service-worker/update integrations. */
export const flushAllCloudEvents = flushCloudSync;

/** Settle this event's autosave before an explicit owner RPC uses its revision. */
export async function flushCloudEvent(eventId: string): Promise<void> {
  const session = active;
  if (!session || !supabase) return;
  await waitWithTimeout((async () => {
    await session.bootstrap;
    await flushEventCatalogPersistence();
    if (active !== session) throw new Error('The signed-in account changed. Reload this event.');
    cancelPendingPush(session, eventId);
    await session.pendingById.get(eventId);
    cancelPendingPush(session, eventId);
    if (session.meta.tombstonesById[eventId]) throw new Error('This event was deleted.');
    if (session.meta.conflictsById[eventId]) throw new Error(session.meta.conflictsById[eventId].message);
    if (session.meta.dirtyById[eventId]) {
      const snapshot = session.dirtySnapshots.get(eventId) ?? currentEventWithId(eventId);
      if (snapshot) await queuePush(session, snapshot);
    }
    if (active !== session) throw new Error('The signed-in account changed. Reload this event.');
    if (session.meta.dirtyById[eventId]) {
      throw new Error(session.lastError ?? 'This event is still waiting to sync. Retry when connected.');
    }
  })(), FLUSH_TIMEOUT_MS);
}

/**
 * Record a local body mutation. A -> B marks B dirty but deliberately does not
 * tombstone A: that transition is event selection, not deletion.
 */
export function markLocalEventMutation(
  event: VersionedEventState | null,
  previous: VersionedEventState | null,
): boolean {
  if (isApplyingCatalogEvent()) return false;
  if (event && applyingExternalIds.has(event.id)) return false;
  if (!event && applyingExternalNull) return false;
  if (event && previous && event.id === previous.id) {
    if (event === previous || eventFingerprint(event) === eventFingerprint(previous)) {
      return false;
    }
  }

  if (!event) return previous ? markLocalEventDeleted(previous.id) : false;

  const session = active;
  if (session) {
    recordDirty(session, event);
    return true;
  }

  const userId = readLastUserId();
  const ledger = readLocalMutationLedger(userId);
  if (ledger.tombstonesById[event.id]) return false;
  const previousMarker = ledger.dirtyById[event.id];
  ledger.dirtyById[event.id] = {
    ...dirtyMarkerFor(event),
    lineageId: previousMarker?.lineageId ?? newId(),
    ...(previousMarker?.baseRevision !== undefined ? { baseRevision: previousMarker.baseRevision } : {}),
  };
  writeLocalMutationLedger(userId, ledger);
  return true;
}

/** Apply one cross-tab body snapshot without replacing unrelated events. */
export function applyStorageBroadcast(
  event: VersionedEventState | null,
  pinnedEventId: string | null = null,
): boolean {
  if (!event) {
    // A legacy v2 null message has no exact event id. Treating it as a delete
    // would let an old installed PWA cancel whichever competition the new tab
    // happens to be viewing, so it is intentionally ignored.
    return false;
  }
  if (hasTombstone(event.id)) return false;

  const session = active;
  // The originating tab owns the mutation. Receiving displays must not enlist
  // themselves as a competing cloud writer for the same base revision.
  if (session?.meta.dirtyById[event.id]) return false;
  void saveExternalEvent(event).catch((error) => {
    useEventStore.setState({ lastError: errorMessage(error) });
  });
  const activeId = useEventCatalogStore.getState().activeEventId;
  const shouldDisplay = pinnedEventId
    ? pinnedEventId === event.id
    : activeId === event.id || useEventStore.getState().event?.id === event.id;
  if (shouldDisplay) setExternalActiveEvent(event);
  return true;
}

/** Apply one exact cross-tab deletion and retry its idempotent cloud RPC. */
export function applyStorageEventDeletion(eventId: string): boolean {
  if (!eventId) return false;
  markLocalEventDeleted(eventId);
  void removeExternalEvent(eventId);
  return true;
}

/** Follow another tab unless this display is pinned to a different event. */
export function applyStorageEventSelection(
  eventId: string,
  pinnedEventId: string | null = null,
): boolean {
  if (!eventId || (pinnedEventId && pinnedEventId !== eventId)) return false;
  void (async () => {
    const event = await useEventCatalogStore.getState().selectEvent(eventId);
    if (event) setExternalActiveEvent(event);
  })();
  return true;
}

export function isApplyingExternalEvent(eventId: string | null): boolean {
  return eventId ? applyingExternalIds.has(eventId) : applyingExternalNull;
}

async function bootstrapSession(session: Session): Promise<void> {
  await useEventCatalogStore.getState().initialize();
  if (active !== session || !supabase) return;

  const [eventResult, tombstoneResult, localRecords] = await Promise.all([
    supabase
      .from('events')
      .select('id, state, updated_at, revision')
      .eq('user_id', session.userId)
      .order('updated_at', { ascending: false }),
    supabase
      .from('event_tombstones')
      .select('event_id, deleted_at')
      .eq('user_id', session.userId),
    safeListLocalRecords(),
  ]);
  if (active !== session) return;
  if (eventResult.error) throw eventResult.error;
  if (tombstoneResult.error) {
    console.warn('[cloudSync] tombstone pull failed:', tombstoneResult.error.message);
  }

  const tombstones = (tombstoneResult.data ?? []) as CloudTombstoneRow[];
  for (const row of tombstones) {
    if (!row?.event_id) continue;
    await applyRemoteDeletion(
      session,
      row.event_id,
      parseTimestamp(row.deleted_at),
      false,
    );
  }
  if (active !== session) return;

  const remoteRows = ((eventResult.data ?? []) as CloudEventRow[])
    .filter((row) => row?.id && row.state);
  const remoteById = new Map(remoteRows.map((row) => [row.id, row]));
  await restorePendingDrafts(session, localRecords);
  if (active !== session) return;

  for (const row of remoteRows) {
    if (!row.state || session.meta.tombstonesById[row.id] || session.meta.conflictsById[row.id]) continue;
    const remoteAt = parseTimestamp(row.updated_at);
    if (session.meta.dirtyById[row.id]) {
      // An operator can edit while the initial pull is still in flight. The
      // in-memory dirty snapshot is newer than the IndexedDB list captured at
      // bootstrap start, so never replace it with that stale local record.
      const snapshot = session.dirtySnapshots.get(row.id);
      if (snapshot) {
        session.dirtySnapshots.set(row.id, cloneEvent(snapshot));
        const attempt = session.meta.attemptsById[row.id];
        if (attempt) session.meta.dirtyById[row.id].baseRevision = attempt.baseRevision;
        if (isLegacySnapshot(snapshot) && session.meta.dirtyById[row.id].baseRevision === undefined) {
          // Upgrading an old dirty draft cannot infer its base from wall-clock
          // timestamps. An identical server state needs no save. Divergent
          // drafts require explicit recovery, so neither device loses work.
          if (eventFingerprint(snapshot) === eventFingerprint(row.state)) {
            clearDirtyEvent(session, row.id);
            await applyRemoteUpsert(session, row.state, remoteAt, parseRevision(row.revision));
          } else {
            setConflict(session, snapshot, 'This device has changes without a known cloud version. Review them before loading the cloud event.');
          }
        }
      }
      continue;
    }
    // Modification dates from a device clock never authorize a write.
    await applyRemoteUpsert(session, row.state, remoteAt, parseRevision(row.revision));
  }

  for (const eventId of Object.keys(session.meta.dirtyById)) {
    if (remoteById.has(eventId) || session.meta.tombstonesById[eventId] || session.meta.conflictsById[eventId]) continue;
    const marker = session.meta.dirtyById[eventId];
    const snapshot = session.dirtySnapshots.get(eventId);
    if (snapshot && isLegacySnapshot(snapshot) && marker.baseRevision === undefined) {
      marker.baseRevision = session.meta.legacyRevisionsById[eventId] ?? '0';
    }
  }
  for (const eventId of Object.keys(session.meta.dirtyById)) {
    if (session.meta.tombstonesById[eventId] || session.meta.conflictsById[eventId]) continue;
    const snapshot = session.dirtySnapshots.get(eventId);
    if (snapshot) schedulePush(session, snapshot);
  }
  for (const [eventId, marker] of Object.entries(session.meta.tombstonesById)) {
    if (marker.pending) void queueDelete(session, eventId);
  }
  writeSyncMeta(session.userId, session.meta);
}

/** Recover the saved pending body before comparing cloud rows or resuming a failed pull. */
async function restorePendingDrafts(session: Session, localRecords: EventCatalogRecord[]): Promise<void> {
  const localById = new Map(localRecords.map((record) => [record.id, record]));
  for (const eventId of Object.keys(session.meta.dirtyById)) {
    if (active !== session) return;
    if (session.meta.tombstonesById[eventId] || session.meta.conflictsById[eventId]) continue;
    const marker = session.meta.dirtyById[eventId];
    if (!marker) continue;
    const record = localById.get(eventId);
    const current = currentEventWithId(eventId);
    const inMemory = session.dirtySnapshots.get(eventId);
    let durableDraft: VersionedEventState | null = null;
    try {
      durableDraft = marker.fingerprint ? parseEventState(JSON.parse(marker.fingerprint)) : null;
    } catch { /* Old markers may contain no recoverable event body. */ }
    const matchesMarker = (event: VersionedEventState | undefined | null) => event?.id === eventId
      && (!marker.fingerprint || eventFingerprint(event) === marker.fingerprint);
    const snapshot = inMemory && matchesMarker(inMemory) ? inMemory
      : matchesMarker(durableDraft) ? durableDraft
      : matchesMarker(current) ? current
      : matchesMarker(record?.state) ? record?.state : null;
    if (!snapshot) {
      session.dirtySnapshots.delete(eventId);
      session.lastError = 'A saved pending draft is unreadable or belongs to a different event. Your stored data is kept. Export a backup before retrying.';
      continue;
    }
    session.dirtySnapshots.set(eventId, cloneEvent(snapshot));
    if ((!inMemory || !matchesMarker(inMemory)) && durableDraft?.id === eventId && (!record || eventFingerprint(record.state) !== marker.fingerprint)) {
      await saveExternalEvent(snapshot);
      if (active !== session) return;
      if (session.meta.dirtyById[eventId] !== marker) continue;
      if (current && record && currentEventWithId(eventId) === current
        && eventFingerprint(current) === eventFingerprint(record.state)) setExternalActiveEvent(snapshot);
    }
  }
}

/** Retry durable v3 markers even when the initial cloud pull failed. */
async function resumePendingSessionMutations(session: Session): Promise<void> {
  if (active !== session) return;
  await useEventCatalogStore.getState().initialize();
  const localRecords = await safeListLocalRecords();
  if (active !== session) return;
  await restorePendingDrafts(session, localRecords);
  if (active !== session) return;

  for (const [eventId, marker] of Object.entries(session.meta.tombstonesById)) {
    if (marker.pending) void queueDelete(session, eventId);
  }
  for (const eventId of Object.keys(session.meta.dirtyById)) {
    if (session.meta.tombstonesById[eventId] || session.meta.conflictsById[eventId]) continue;
    const snapshot = session.dirtySnapshots.get(eventId);
    if (snapshot) schedulePush(session, snapshot);
  }
}

async function applyRemoteUpsert(
  session: Session,
  event: VersionedEventState,
  remoteAt: number,
  revision?: string,
): Promise<void> {
  if (active !== session || session.meta.tombstonesById[event.id]) return;
  if (session.meta.dirtyById[event.id]) return;
  const knownAt = session.meta.remoteUpdatedAtById[event.id] ?? 0;
  if (isLegacySnapshot(event)) {
    if (revision === undefined) {
      session.lastError = 'Cloud revision support is unavailable. Update the server before syncing this event.';
      publishStatus(session, 'error');
      return;
    }
    const knownRevision = session.meta.legacyRevisionsById[event.id];
    if (knownRevision !== undefined && BigInt(revision) < BigInt(knownRevision)) return;
  } else if (remoteAt && remoteAt < knownAt) return;

  const saved = await saveEventToLocalCatalog(event, {
    updatedAt: remoteAt || Date.now(),
    makeActive: false,
  });
  if (!saved || active !== session) return;
  // A local edit or tombstone may have arrived while IndexedDB was writing.
  if (session.meta.dirtyById[event.id] || session.meta.tombstonesById[event.id]) return;
  session.meta.remoteUpdatedAtById[event.id] = Math.max(remoteAt, knownAt);
  if (revision !== undefined && isLegacySnapshot(event)) session.meta.legacyRevisionsById[event.id] = revision;
  writeSyncMeta(session.userId, session.meta);

  if (
    useEventCatalogStore.getState().activeEventId === event.id
    || useEventStore.getState().event?.id === event.id
  ) setExternalActiveEvent(event);
}

async function applyRemoteDeletion(
  session: Session,
  eventId: string,
  deletedAt: number,
  pending: boolean,
): Promise<void> {
  if (active !== session) return;
  cancelPendingPush(session, eventId);
  const localDraft = session.dirtySnapshots.get(eventId)
    ?? (session.meta.dirtyById[eventId] ? currentEventWithId(eventId) : null);
  const wasActive = currentEventWithId(eventId) !== null;
  session.meta.tombstonesById[eventId] = {
    deletedAt: Math.max(deletedAt, session.meta.tombstonesById[eventId]?.deletedAt ?? 0),
    pending,
  };
  writeSyncMeta(session.userId, session.meta);
  // Close this exact facade before asynchronous recovery writes. Subsequent
  // score actions cannot mutate an event already deleted on the server.
  if (wasActive) setExternalActiveEvent(null);
  if (localDraft) {
    setConflict(session, localDraft, 'This event was deleted on another device. A local recovery copy will be kept before removing it here.', true);
    // Do not remove the last durable local body if creating its recovery copy
    // fails. The tombstone below still prevents any cloud resurrection.
    try {
      await archiveConflictDraft(session, eventId);
    } catch (error) {
      session.meta.tombstonesById[eventId] = { deletedAt, pending: false };
      writeSyncMeta(session.userId, session.meta);
      throw error;
    }
  }
  session.dirtySnapshots.delete(eventId);
  delete session.meta.dirtyById[eventId];
  delete session.meta.attemptsById[eventId];
  delete session.meta.legacyRevisionsById[eventId];
  delete session.meta.remoteUpdatedAtById[eventId];
  writeSyncMeta(session.userId, session.meta);
  writeLocalDeletionMarker(session.userId, eventId, session.meta.tombstonesById[eventId]);
  await removeExternalEvent(eventId);
  if (wasActive && !useEventStore.getState().event) {
    const nextId = useEventCatalogStore.getState().activeEventId;
    const next = nextId && nextId !== eventId ? await useEventCatalogStore.getState().loadEvent(nextId) : null;
    if (!useEventStore.getState().event) setExternalActiveEvent(next);
  }
}

async function saveExternalEvent(event: VersionedEventState): Promise<void> {
  await saveEventToLocalCatalog(event, {
    updatedAt: Date.now(),
    makeActive: false,
  });
}

async function removeExternalEvent(eventId: string): Promise<void> {
  applyingExternalIds.add(eventId);
  try {
    await removeEventFromLocalCatalog(eventId);
  } finally {
    applyingExternalIds.delete(eventId);
  }
}

function setExternalActiveEvent(event: VersionedEventState | null): void {
  if (!event) {
    applyingExternalNull = true;
    try {
      applyExternalEventToActiveFacade(null);
    } finally {
      applyingExternalNull = false;
    }
    return;
  }
  applyingExternalIds.add(event.id);
  try {
    applyExternalEventToActiveFacade(event);
  } finally {
    applyingExternalIds.delete(event.id);
  }
}

function recordDirty(session: Session, event: VersionedEventState, changedAt = Date.now()): void {
  if (session.meta.tombstonesById[event.id]) return;
  const previousMarker = session.meta.dirtyById[event.id];
  const marker = {
    ...dirtyMarkerFor(event, changedAt),
    lineageId: previousMarker?.lineageId ?? newId(),
    ...(isLegacySnapshot(event) && (previousMarker?.baseRevision ?? session.meta.legacyRevisionsById[event.id]) !== undefined
      ? { baseRevision: previousMarker?.baseRevision ?? session.meta.legacyRevisionsById[event.id] }
      : {}),
  };
  session.meta.dirtyById[event.id] = marker;
  session.dirtySnapshots.set(event.id, cloneEvent(event));
  writeSyncMeta(session.userId, session.meta);

  const ledger = readLocalMutationLedger(session.userId);
  ledger.dirtyById[event.id] = marker;
  delete ledger.tombstonesById[event.id];
  writeLocalMutationLedger(session.userId, ledger);
  if (session.meta.conflictsById[event.id]) {
    if (session.meta.conflictsById[event.id].localFingerprint !== marker.fingerprint) delete session.meta.conflictsById[event.id].recoveryId;
    session.meta.conflictsById[event.id].localFingerprint = marker.fingerprint;
    writeSyncMeta(session.userId, session.meta);
    publishStatus(session, 'error', session.meta.conflictsById[event.id].message);
    return;
  }
  session.lastError = Object.values(session.meta.conflictsById)[0]?.message ?? null;
  publishStatus(session, 'pending', null);
  schedulePush(session, event);
}

function schedulePush(session: Session, event: VersionedEventState): void {
  cancelPendingPush(session, event.id);
  if (session.meta.conflictsById[event.id]) return;
  const snapshot = cloneEvent(event);
  session.pushTimers.set(event.id, setTimeout(() => {
    session.pushTimers.delete(event.id);
    void queuePush(session, snapshot);
  }, PUSH_DEBOUNCE_MS));
}

function queuePush(session: Session, event: VersionedEventState): Promise<void> {
  let snapshot = cloneEvent(event);
  let snapshotFingerprint = eventFingerprint(snapshot);
  publishStatus(session, 'syncing');
  return enqueueRemote(session, event.id, async () => {
    if (!supabase || active !== session || session.meta.tombstonesById[event.id] || session.meta.conflictsById[event.id]) return;
    // Only the latest pending draft may be sent when an earlier save finishes.
    const pendingSnapshot = session.dirtySnapshots.get(event.id);
    if (!session.meta.dirtyById[event.id]) return;
    if (pendingSnapshot) snapshot = cloneEvent(pendingSnapshot);
    snapshotFingerprint = eventFingerprint(snapshot);
    const marker = session.meta.dirtyById[event.id];
    if (marker.fingerprint && marker.fingerprint !== snapshotFingerprint) {
      session.lastError = 'The pending draft does not match the saved event. Your stored data is kept. Retry sync before switching devices.';
      return;
    }
    if (isAmericanoEventV3(snapshot)) {
      // A queued save may have been superseded while an earlier one was in
      // flight. Use the current pending draft and its acknowledged revision.
      if (!session.meta.dirtyById[event.id]) return;
      const pendingDraft = session.dirtySnapshots.get(event.id);
      if (pendingDraft && isAmericanoEventV3(pendingDraft)) snapshot = cloneEvent(pendingDraft) as typeof pendingDraft;
      if (!isAmericanoEventV3(snapshot)) return;
      snapshotFingerprint = eventFingerprint(snapshot);
      const reply = await saveAmericanoEventV3(snapshot, snapshot.revision, undefined, session.userId);
      if (reply.status === 'rejected') throw new Error(reply.message);
      if (reply.status === 'conflict') {
        setConflict(session, snapshot, 'This Americano changed on another device. Review the local draft before loading the cloud event.');
        return;
      }
      if (active !== session || session.meta.tombstonesById[event.id]) return;
      const current = currentEventWithId(snapshot.id);
      if (current && eventFingerprint(current) === snapshotFingerprint) {
        await saveExternalEvent(reply.snapshot.event.state);
        const afterSave = currentEventWithId(snapshot.id);
        if (afterSave && eventFingerprint(afterSave) === snapshotFingerprint) setExternalActiveEvent(reply.snapshot.event.state);
      }
      const newerDraft = session.dirtySnapshots.get(event.id);
      if (newerDraft && isAmericanoEventV3(newerDraft)
        && newerDraft.revision === snapshot.revision
        && eventFingerprint(newerDraft) !== snapshotFingerprint) {
        // Only advance edits descended from our own successful save. A server
        // conflict never enters this path and is never overwritten or retried.
        const rebased = { ...newerDraft, revision: reply.snapshot.event.state.revision };
        recordDirty(session, rebased);
        await saveExternalEvent(rebased);
        const latest = currentEventWithId(event.id);
        if (latest && eventFingerprint(latest) === eventFingerprint(newerDraft)) setExternalActiveEvent(rebased);
      }
      const latestMarker = session.meta.dirtyById[event.id];
      if (latestMarker?.fingerprint === snapshotFingerprint) {
        delete session.meta.dirtyById[event.id];
        session.dirtySnapshots.delete(event.id);
        clearLocalDirtyMarker(session.userId, event.id, snapshotFingerprint);
        writeSyncMeta(session.userId, session.meta);
      }
      session.lastError = null;
      return;
    }
    if (isAmericanoEventV2(snapshot)) {
      const reply = await saveAmericanoEventV2(snapshot, snapshot.revision);
      if (reply.status === 'rejected') throw new Error(reply.message);
      if (reply.status === 'conflict') {
        setConflict(session, snapshot, 'This Americano changed on another device. Review the local draft before loading the cloud event.');
        return;
      }
      if (active !== session || session.meta.tombstonesById[event.id]) return;
      const current = currentEventWithId(snapshot.id);
      if (current && eventFingerprint(current) === snapshotFingerprint) {
        await saveExternalEvent(reply.snapshot.event.state);
        const afterSave = currentEventWithId(snapshot.id);
        if (afterSave && eventFingerprint(afterSave) === snapshotFingerprint) setExternalActiveEvent(reply.snapshot.event.state);
      }
      const latestMarker = session.meta.dirtyById[event.id];
      if (latestMarker?.fingerprint === snapshotFingerprint) {
        delete session.meta.dirtyById[event.id];
        session.dirtySnapshots.delete(event.id);
        clearLocalDirtyMarker(session.userId, event.id, snapshotFingerprint);
        writeSyncMeta(session.userId, session.meta);
      }
      session.lastError = null;
      return;
    }
    await pushLegacyEvent(session, snapshot);
  });
}

async function pushLegacyEvent(session: Session, latest: VersionedEventState): Promise<void> {
  if (!supabase) return;
  let attempt = session.meta.attemptsById[latest.id];
  // Another tab may already own an ambiguous request for this shared draft.
  // Reuse its durable payload/receipt instead of issuing another CAS mutation.
  const marker = session.meta.dirtyById[latest.id];
  const shared = readSyncMeta(session.userId).attemptsById[latest.id];
  if (!attempt && shared?.lineageId && shared.lineageId === marker?.lineageId) attempt = shared;
  if (attempt && (!attempt.lineageId || attempt.lineageId !== marker?.lineageId) && attempt.fingerprint !== eventFingerprint(latest)) {
    setConflict(session, latest, 'Another tab has an unsettled save for this event. Your separate local draft is kept for review.');
    return;
  }
  if (!attempt) {
    attempt = {
      requestId: newId(),
      baseRevision: session.meta.dirtyById[latest.id]?.baseRevision ?? '0',
      fingerprint: eventFingerprint(latest),
      lineageId: marker?.lineageId,
    };
    session.meta.attemptsById[latest.id] = attempt;
    writeSyncMeta(session.userId, session.meta);
  }
  session.meta.attemptsById[latest.id] = attempt;
  const attemptedState = parseEventState(JSON.parse(attempt.fingerprint));
  const { data, error } = await supabase.rpc('organizer_save_legacy_event', {
    p_event_id: latest.id,
    p_state: attemptedState,
    p_base_revision: attempt.baseRevision,
    p_request_id: attempt.requestId,
  });
  if (error) throw error;
  if (active !== session || session.meta.tombstonesById[latest.id]) return;
  const reply = data as { status?: string; revision?: string; committedRevision?: string; state?: unknown; updatedAt?: string } | null;
  if (reply?.status === 'deleted') {
    await applyRemoteDeletion(session, latest.id, Date.now(), false);
    return;
  }
  if (reply?.status === 'conflict' || (reply?.status === 'replayed' && reply.revision !== reply.committedRevision)) {
    setConflict(session, session.dirtySnapshots.get(latest.id) ?? latest, 'This event changed on another device. Your local draft is kept. Review it before loading the cloud event.');
    return;
  }
  const revision = parseRevision(reply?.revision);
  if ((reply?.status !== 'applied' && reply?.status !== 'replayed') || revision === undefined) {
    throw new Error('The cloud returned an invalid save acknowledgement. Your draft is still on this device.');
  }
  const acknowledged = parseEventState(reply.state);
  if (acknowledged.id !== latest.id || !isLegacySnapshot(acknowledged)) throw new Error('The cloud returned a different event.');
  session.meta.legacyRevisionsById[latest.id] = revision;
  session.meta.remoteUpdatedAtById[latest.id] = parseTimestamp(reply.updatedAt);
  delete session.meta.attemptsById[latest.id];
  const currentDirty = session.meta.dirtyById[latest.id];
  if (currentDirty?.fingerprint === attempt.fingerprint) {
    clearDirtyEvent(session, latest.id);
  } else if (currentDirty) {
    // Newer local edits descend from this acknowledged save, so advance only
    // their base. A server conflict never enters this branch.
    currentDirty.baseRevision = revision;
    const ledger = readLocalMutationLedger(session.userId);
    if (ledger.dirtyById[latest.id]?.fingerprint === currentDirty.fingerprint) ledger.dirtyById[latest.id] = currentDirty;
    writeLocalMutationLedger(session.userId, ledger);
    const next = session.dirtySnapshots.get(latest.id);
    if (next) schedulePush(session, next);
  }
  session.lastError = Object.values(session.meta.conflictsById)[0]?.message ?? null;
  writeSyncMeta(session.userId, session.meta);
}

function queueDelete(session: Session, eventId: string): Promise<void> {
  cancelPendingPush(session, eventId);
  return enqueueRemote(session, eventId, async () => {
    if (!supabase) return;
    const marker = session.meta.tombstonesById[eventId];
    if (!marker?.pending) return;
    if (marker.protocolVersion === 2 && marker.baseRevision) {
      const reply = await deleteAmericanoEventV2({ eventId, baseEventRevision: marker.baseRevision });
      if (reply.status === 'rejected') throw new Error(reply.message);
      if (reply.status === 'conflict') throw new Error('This Americano changed before it could be deleted. Reload it and confirm deletion again.');
      if (!('deletedAt' in reply)) throw new Error('The server returned an invalid Americano deletion response.');
      markTombstoneSynced(session, eventId, parseTimestamp(reply.deletedAt) || marker.deletedAt);
      return;
    }
    const { data, error } = await supabase.rpc('delete_event', {
      p_event_id: eventId,
    });
    if (error) {
      // A never-uploaded local draft has no server row. Local removal is
      // already complete; the exact-id RPC intentionally reveals no owner data.
      if (/could not be found|not found/i.test(error.message)) {
        markTombstoneSynced(session, eventId, marker.deletedAt);
        return;
      }
      throw new Error(error.message);
    }
    markTombstoneSynced(session, eventId, parseTimestamp(data) || marker.deletedAt);
  });
}

function markTombstoneSynced(session: Session, eventId: string, deletedAt: number): void {
  const current = session.meta.tombstonesById[eventId];
  if (!current) return;
  const synced = {
    deletedAt: Math.max(deletedAt, current.deletedAt),
    pending: false,
    ...(current.protocolVersion === 2 ? { protocolVersion: 2 as const, baseRevision: current.baseRevision } : {}),
  };
  session.meta.tombstonesById[eventId] = synced;
  delete session.meta.dirtyById[eventId];
  delete session.meta.remoteUpdatedAtById[eventId];

  // A request from a stopped session may finish after the same user has made
  // new edits in a replacement session. Update only this event's marker so the
  // late completion cannot overwrite unrelated dirty events.
  const currentSession = active?.userId === session.userId ? active : null;
  if (currentSession && currentSession !== session) {
    currentSession.meta.tombstonesById[eventId] = synced;
    delete currentSession.meta.dirtyById[eventId];
    delete currentSession.meta.remoteUpdatedAtById[eventId];
    writeSyncMeta(currentSession.userId, currentSession.meta);
  } else if (currentSession === session) {
    writeSyncMeta(session.userId, session.meta);
  } else {
    const persisted = readSyncMeta(session.userId);
    persisted.tombstonesById[eventId] = synced;
    delete persisted.dirtyById[eventId];
    delete persisted.remoteUpdatedAtById[eventId];
    writeSyncMeta(session.userId, persisted);
  }
  writeLocalDeletionMarker(session.userId, eventId, synced);
}

function enqueueRemote(
  session: Session,
  eventId: string,
  operation: () => Promise<void>,
): Promise<void> {
  const key = `${session.userId}:${eventId}`;
  const previous = remoteQueues.get(key) ?? Promise.resolve();
  const raw = previous.catch(() => undefined).then(operation);
  const observed = raw.catch((error) => {
    session.lastError = errorMessage(error);
    publishStatus(session, 'error', session.lastError);
    if (isRetryableError(error) && !session.meta.conflictsById[eventId]) scheduleRecovery(session);
    console.warn(`[cloudSync] ${eventId} operation failed:`, errorMessage(error));
  });
  remoteQueues.set(key, observed);
  session.pendingById.set(eventId, observed);
  void observed.finally(() => {
    if (remoteQueues.get(key) === observed) remoteQueues.delete(key);
    if (session.pendingById.get(eventId) === observed) session.pendingById.delete(eventId);
    publishStatus(session);
  });
  return observed;
}

function cancelPendingPush(session: Session, eventId: string): void {
  const timer = session.pushTimers.get(eventId);
  if (!timer) return;
  clearTimeout(timer);
  session.pushTimers.delete(eventId);
}

function cancelAllPendingPushes(session: Session): void {
  for (const timer of session.pushTimers.values()) clearTimeout(timer);
  session.pushTimers.clear();
}

function adoptLocalMutationLedger(session: Session): void {
  // Never assign anonymous/device-wide edits to whichever account happens to
  // sign in next. That could leak a previous organiser's events on a shared
  // iPad. Explicit edits made during this user session create their own
  // per-user dirty markers through recordDirty().
  const ledger = readLocalMutationLedger(session.userId);
  const persisted = readSyncMeta(session.userId);
  for (const [eventId, attempt] of Object.entries(persisted.attemptsById)) {
    const marker = session.meta.dirtyById[eventId] ?? ledger.dirtyById[eventId];
    if (!session.meta.attemptsById[eventId] && attempt.lineageId && attempt.lineageId === marker?.lineageId) session.meta.attemptsById[eventId] = attempt;
  }
  session.meta.dirtyById = {
    ...ledger.dirtyById,
    ...session.meta.dirtyById,
  };
  session.meta.tombstonesById = mergeTombstones(
    session.meta.tombstonesById,
    ledger.tombstonesById,
  );
  for (const eventId of Object.keys(session.meta.tombstonesById)) {
    delete session.meta.dirtyById[eventId];
  }
  writeLocalMutationLedger(session.userId, ledger);
  writeSyncMeta(session.userId, session.meta);
}

function writeLocalDeletionMarker(
  userId: string,
  eventId: string,
  marker: TombstoneMarker,
): void {
  const ledger = readLocalMutationLedger(userId);
  delete ledger.dirtyById[eventId];
  ledger.tombstonesById[eventId] = marker;
  writeLocalMutationLedger(userId, ledger);
}

function clearLocalDirtyMarker(
  userId: string,
  eventId: string,
  fingerprint: string,
): void {
  const ledger = readLocalMutationLedger(userId);
  if (ledger.dirtyById[eventId]?.fingerprint !== fingerprint) return;
  delete ledger.dirtyById[eventId];
  writeLocalMutationLedger(userId, ledger);
}

function hasTombstone(eventId: string): boolean {
  if (active?.meta.tombstonesById[eventId]) return true;
  const userId = active?.userId ?? readLastUserId();
  return Boolean(readLocalMutationLedger(userId).tombstonesById[eventId]);
}

function currentEventWithId(eventId: string): VersionedEventState | null {
  const current = useEventStore.getState().event as VersionedEventState | null;
  return current?.id === eventId ? current : null;
}

async function safeListLocalRecords(): Promise<EventCatalogRecord[]> {
  try {
    return await listLocalEventRecords();
  } catch (error) {
    console.warn('[cloudSync] local catalog read failed:', errorMessage(error));
    return [];
  }
}

function emptyLedger(): MutationLedger {
  return { dirtyById: {}, tombstonesById: {} };
}

function emptySyncMeta(): SyncMeta {
  return { ...emptyLedger(), remoteUpdatedAtById: {}, legacyRevisionsById: {}, attemptsById: {}, conflictsById: {} };
}

function readSyncMeta(userId: string): SyncMeta {
  const value = readJson<Partial<SyncMeta>>(`${META_KEY_PREFIX}${userId}`);
  if (value) {
    return {
      dirtyById: sanitizeDirtyMap(value.dirtyById),
      tombstonesById: sanitizeTombstoneMap(value.tombstonesById),
      remoteUpdatedAtById: sanitizeNumberMap(value.remoteUpdatedAtById),
      legacyRevisionsById: sanitizeRevisionMap(value.legacyRevisionsById),
      attemptsById: sanitizeAttempts(value.attemptsById),
      conflictsById: sanitizeConflicts(value.conflictsById),
    };
  }

  // Non-destructive migration from the old single-event marker. The former
  // clear-all flag is intentionally not migrated; multi-event sync never
  // performs an account-wide event delete.
  const legacy = readJson<{
    lastSyncedEventId?: string | null;
    dirtyEventId?: string | null;
    tombstoneEventId?: string | null;
  }>(`${LEGACY_META_KEY_PREFIX}${userId}`);
  if (!legacy) return emptySyncMeta();
  const migrated = emptySyncMeta();
  if (legacy.lastSyncedEventId) migrated.remoteUpdatedAtById[legacy.lastSyncedEventId] = 0;
  if (legacy.dirtyEventId) migrated.dirtyById[legacy.dirtyEventId] = {
    fingerprint: '',
    changedAt: 0,
  };
  // Do not promote a legacy cancellation marker into a durable tombstone.
  // Older builds could leave this marker behind when a cancelled event later
  // reappeared; only an explicit v3 exact-id delete is destructive.
  writeSyncMeta(userId, migrated);
  removeStorageKey(`${LEGACY_META_KEY_PREFIX}${userId}`);
  return migrated;
}

function writeSyncMeta(userId: string, meta: SyncMeta): void {
  writeJson(`${META_KEY_PREFIX}${userId}`, meta);
}

function readLocalMutationLedger(userId: string | null): MutationLedger {
  const suffix = userId ?? 'anonymous';
  const value = readJson<Partial<MutationLedger>>(`${LOCAL_MUTATION_KEY_PREFIX}${suffix}`);
  if (value) {
    return {
      dirtyById: sanitizeDirtyMap(value.dirtyById),
      tombstonesById: sanitizeTombstoneMap(value.tombstonesById),
    };
  }

  const legacy = readJson<{
    eventId?: string | null;
    fingerprint?: string | null;
    cancelledEventId?: string | null;
  }>(`${LEGACY_MUTATION_KEY_PREFIX}${suffix}`);
  if (!legacy) return emptyLedger();
  const migrated = emptyLedger();
  if (legacy.eventId) migrated.dirtyById[legacy.eventId] = {
    fingerprint: legacy.fingerprint ?? '',
    changedAt: 0,
  };
  // As above, legacy anonymous/user cancellation markers are deliberately
  // ignored. They did not have the multi-event exact-delete safety contract.
  writeLocalMutationLedger(userId, migrated);
  removeStorageKey(`${LEGACY_MUTATION_KEY_PREFIX}${suffix}`);
  return migrated;
}

function writeLocalMutationLedger(userId: string | null, ledger: MutationLedger): void {
  writeJson(`${LOCAL_MUTATION_KEY_PREFIX}${userId ?? 'anonymous'}`, ledger);
}

function removeStorageKey(key: string): void {
  try {
    globalThis.localStorage?.removeItem(key);
  } catch {
    // Storage migration is best effort; v3 keys remain the source of truth.
  }
}

function readLastUserId(): string | null {
  try {
    return globalThis.localStorage?.getItem(LAST_USER_KEY) ?? null;
  } catch {
    return null;
  }
}

function writeLastUserId(userId: string): void {
  try {
    globalThis.localStorage?.setItem(LAST_USER_KEY, userId);
  } catch {
    // Cloud sync continues for this page session.
  }
}

function readJson<T>(key: string): T | null {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? JSON.parse(raw) as T : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // Marker storage can be unavailable/full. IndexedDB still owns event data.
  }
}

function sanitizeDirtyMap(value: unknown): Record<string, DirtyMarker> {
  if (!value || typeof value !== 'object') return {};
  const result: Record<string, DirtyMarker> = {};
  for (const [eventId, marker] of Object.entries(value)) {
    if (!marker || typeof marker !== 'object') continue;
    const candidate = marker as Partial<DirtyMarker>;
    result[eventId] = {
      fingerprint: normalizeStoredFingerprint(candidate.fingerprint),
      changedAt: typeof candidate.changedAt === 'number' ? candidate.changedAt : 0,
      ...(parseRevision(candidate.baseRevision) !== undefined ? { baseRevision: parseRevision(candidate.baseRevision) } : {}),
      ...(typeof candidate.lineageId === 'string' ? { lineageId: candidate.lineageId } : {}),
    };
  }
  return result;
}

function sanitizeTombstoneMap(value: unknown): Record<string, TombstoneMarker> {
  if (!value || typeof value !== 'object') return {};
  const result: Record<string, TombstoneMarker> = {};
  for (const [eventId, marker] of Object.entries(value)) {
    if (!marker || typeof marker !== 'object') continue;
    const candidate = marker as Partial<TombstoneMarker>;
    result[eventId] = {
      deletedAt: typeof candidate.deletedAt === 'number' ? candidate.deletedAt : 0,
      pending: candidate.pending !== false,
      ...(candidate.protocolVersion === 2 && typeof candidate.baseRevision === 'string'
        ? { protocolVersion: 2 as const, baseRevision: candidate.baseRevision }
        : {}),
    };
  }
  return result;
}

function sanitizeNumberMap(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object') return {};
  const result: Record<string, number> = {};
  for (const [eventId, timestamp] of Object.entries(value)) {
    if (typeof timestamp === 'number' && Number.isFinite(timestamp)) result[eventId] = timestamp;
  }
  return result;
}

function mergeTombstones(
  first: Record<string, TombstoneMarker>,
  second: Record<string, TombstoneMarker>,
): Record<string, TombstoneMarker> {
  const result = { ...first };
  for (const [eventId, marker] of Object.entries(second)) {
    const current = result[eventId];
    result[eventId] = {
      deletedAt: Math.max(current?.deletedAt ?? 0, marker.deletedAt),
      pending: Boolean(current?.pending || marker.pending),
      ...(marker.protocolVersion === 2 && marker.baseRevision
        ? { protocolVersion: 2 as const, baseRevision: marker.baseRevision }
        : current?.protocolVersion === 2 && current.baseRevision
          ? { protocolVersion: 2 as const, baseRevision: current.baseRevision }
          : {}),
    };
  }
  return result;
}

function dirtyMarkerFor(event: VersionedEventState, changedAt = Date.now()): DirtyMarker {
  return { fingerprint: eventFingerprint(event), changedAt };
}

function eventFingerprint(event: VersionedEventState): string {
  try {
    return JSON.stringify(canonicalJson(event));
  } catch {
    return `${event.id}:${event.createdAt}`;
  }
}

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonicalJson(item)]));
  return value;
}

function normalizeStoredFingerprint(value: unknown): string {
  if (typeof value !== 'string') return '';
  try { return eventFingerprint(parseEventState(JSON.parse(value))); } catch { return value; }
}

function cloneEvent(event: VersionedEventState): VersionedEventState {
  if (typeof globalThis.structuredClone === 'function') return globalThis.structuredClone(event);
  return JSON.parse(JSON.stringify(event)) as VersionedEventState;
}

function parseTimestamp(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return 0;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseRevision(value: unknown): string | undefined {
  if (typeof value === 'string' && /^\d+$/.test(value)) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  return undefined;
}

function isLegacySnapshot(event: VersionedEventState): boolean {
  return !isAmericanoEventV2(event) && !isAmericanoEventV3(event);
}

function clearDirtyEvent(session: Session, eventId: string): void {
  const marker = session.meta.dirtyById[eventId];
  delete session.meta.dirtyById[eventId];
  delete session.meta.attemptsById[eventId];
  session.dirtySnapshots.delete(eventId);
  if (marker) clearLocalDirtyMarker(session.userId, eventId, marker.fingerprint);
  writeSyncMeta(session.userId, session.meta);
}

function setConflict(session: Session, event: VersionedEventState, message: string, deleted = false): void {
  cancelPendingPush(session, event.id);
  session.meta.conflictsById[event.id] = {
    eventId: event.id, name: event.name, message, deleted,
    localFingerprint: eventFingerprint(session.dirtySnapshots.get(event.id) ?? event),
    ...(session.meta.conflictsById[event.id]?.recoveryId ? { recoveryId: session.meta.conflictsById[event.id].recoveryId } : {}),
  };
  session.lastError = message;
  writeSyncMeta(session.userId, session.meta);
  publishStatus(session, 'error', message);
}

function sanitizeRevisionMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object') return {};
  return Object.fromEntries(Object.entries(value).flatMap(([id, token]) => {
    const revision = parseRevision(token);
    return revision === undefined ? [] : [[id, revision]];
  }));
}

function sanitizeAttempts(value: unknown): Record<string, LegacySaveAttempt> {
  if (!value || typeof value !== 'object') return {};
  const result: Record<string, LegacySaveAttempt> = {};
  for (const [id, raw] of Object.entries(value)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Partial<LegacySaveAttempt>;
    const baseRevision = parseRevision(item.baseRevision);
    if (typeof item.requestId === 'string' && baseRevision !== undefined && typeof item.fingerprint === 'string') {
      result[id] = { requestId: item.requestId, baseRevision, fingerprint: normalizeStoredFingerprint(item.fingerprint),
        ...(typeof item.lineageId === 'string' ? { lineageId: item.lineageId } : {}) };
    }
  }
  return result;
}

function sanitizeConflicts(value: unknown): Record<string, CloudConflict> {
  if (!value || typeof value !== 'object') return {};
  const result: Record<string, CloudConflict> = {};
  for (const [id, raw] of Object.entries(value)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Partial<CloudConflict>;
    if (item.eventId === id && typeof item.name === 'string' && typeof item.message === 'string' && typeof item.localFingerprint === 'string') {
      result[id] = { eventId: id, name: item.name, message: item.message, deleted: item.deleted === true, localFingerprint: normalizeStoredFingerprint(item.localFingerprint),
        ...(typeof item.recoveryId === 'string' ? { recoveryId: item.recoveryId } : {}) };
    }
  }
  return result;
}

function isRetryableError(error: unknown): boolean {
  const detail = error as { code?: string; status?: number } | null;
  if (detail?.status && detail.status >= 400 && detail.status < 500 && ![408, 429].includes(detail.status)) return false;
  if (detail?.code && /^(22|23|28|42|P0001|PGRST20)/.test(detail.code)) return false;
  return !/UPDATE_REQUIRED|invalid|not authenticated|not found|do not own|permission denied|conflict|another device|revision support|server revision/i.test(errorMessage(error));
}

function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') return error.message;
  return String(error);
}

function waitWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timed out waiting for cloud sync.')), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error) => {
        clearTimeout(timeout);
        reject(error);
      },
    );
  });
}
