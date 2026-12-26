import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import type {
  Court,
  EventState,
  MainRound,
  Match,
  PendingAssignment,
  Player,
  PlayerAvatar,
  Team,
  EventSettings,
  TournamentFormatId,
} from '@/types/domain';
import { DEFAULT_SETTINGS } from '@/types/domain';
import { bergerRoundCount, splitTeamsIntoGroups } from '@/logic/formats/roundRobin';
import {
  bracketRoundCount,
  buildBracketSlots,
  nextPowerOf2,
} from '@/logic/formats/bracket';
import { newId } from '@/logic/idGen';
import { newSeed } from '@/logic/shuffle';
import { buildQualifierRound, rankTeamsByQualifier, assignRankedTeamsToCourts } from '@/logic/seeding';
import { unresolvedTies } from '@/logic/rotation';
import { validateAssignments, validateQualifierScore } from '@/logic/validation';
import { getFormat } from '@/logic/formats';
import { hapticTick } from '@/lib/haptics';
import { hasCompletedResults } from '@/logic/scoring';
import { canResumeExcludedRound, isKocEvent, isKocRosterLocked, isKocTieRuleLocked, isMatchResultEntered, isSupportedTieRule } from '@/logic/kocRules';
import type { SignupRegistration } from '@/lib/signups';
import { reconcileConfirmedSignupRoster } from '@/utils/rosterReconciliation';
import type { PairingMode, VersionedEventState } from '@/logic/americanoV2/types';
import { createAmericanoEventV2 } from '@/logic/americanoV2/runtime';
import { createAmericanoEventV3 } from '@/logic/americanoV3/runtime';
import {
  LEGACY_EVENT_STORAGE_KEY,
  readLegacyBackup,
  type SaveCatalogEventOptions,
  useEventCatalogStore,
} from './eventCatalog';

function rosterPairKey(playerOne: string, playerTwo: string): string {
  return [playerOne, playerTwo]
    .map((name) => name.trim().toLocaleLowerCase())
    .sort()
    .join('|');
}

export const STORAGE_KEY = LEGACY_EVENT_STORAGE_KEY;

interface State {
  event: EventState | null;
  hydrated: boolean;
  lastError: string | null;
}

interface Actions {
  setHydrated: (v: boolean) => void;
  clearError: () => void;

  /** Ensure the local event catalog is ready and restore its active event. */
  initializeCatalog: () => Promise<void>;
  /** Select a locally stored event and make it the active-event facade. */
  selectEventById: (id: string) => Promise<VersionedEventState | null>;
  /** Load an event into this tab without changing/broadcasting catalog selection. */
  loadPinnedEventById: (id: string) => Promise<VersionedEventState | null>;
  /** Archive/unarchive a local event without deleting its body. */
  archiveLocalEvent: (id: string, archived?: boolean) => Promise<void>;
  /** Permanently remove one event from this device's local catalog. */
  deleteLocalEvent: (id: string) => Promise<void>;

  createEvent: (name: string, format?: TournamentFormatId) => void;
  createAmericanoEvent: (name: string, pairingMode: PairingMode) => void;
  createAmericanoEventV3: (name: string, pairingMode: PairingMode) => void;
  resetEvent: () => void;
  loadEvent: (event: VersionedEventState) => void;
  setFormatConfig: (patch: Record<string, unknown>) => void;
  /** Start a non-qualifier format (e.g. Round Robin) directly into round 1. */
  startTournament: () => void;

  addTeam: (input: { name?: string; player1: string; player2: string; signupPairKey?: string; signupRegistrationId?: string }) => void;
  addTeams: (inputs: Array<{ name?: string; player1: string; player2: string; signupPairKey?: string; signupRegistrationId?: string }>) => void;
  syncConfirmedSignupTeams: (
    registrations: SignupRegistration[],
    capacity: number,
    options?: { includeIgnored?: boolean },
  ) => void;
  updateTeam: (id: string, patch: { name?: string; player1?: string; player2?: string; signupPairKey?: string; signupRegistrationId?: string }) => void;
  removeTeam: (id: string) => void;
  reorderTeams: (orderedIds: string[]) => void;
  setPlayerAvatar: (teamId: string, playerIndex: 0 | 1, avatar: PlayerAvatar | undefined) => void;
  setPointsOverride: (teamId: string, value: number | undefined) => void;

  setCourts: (courts: Court[]) => void;
  renameCourt: (id: string, name: string) => void;
  setCourtPoints: (id: string, pointValue: number) => void;
  addCourt: () => void;
  removeCourt: (id: string) => void;
  reorderCourts: (orderedIdsTopFirst: string[]) => void;

  updateSettings: (patch: Partial<EventSettings>) => void;
  setEventName: (name: string) => void;
  setEventVenue: (venue: string) => void;

  startQualifier: () => void;
  skipQualifierToSeeding: () => void;
  /** Toggle whether the KoC qualifier is used. Flipping it mid-flow (from
   *  'qualifier'/'seeding') resets the event back to 'setup' for consistency. */
  setQualifierEnabled: (enabled: boolean) => void;
  setQualifierScore: (matchId: string, scoreA: number, scoreB: number) => void;
  startQualifierTimer: () => void;
  pauseQualifierTimer: () => void;
  resetQualifierTimer: () => void;
  adjustQualifierTimer: (deltaMs: number) => void;
  confirmQualifierResults: () => void;
  reopenFromSeeding: () => void;
  reorderSeeding: (orderedTeamIds: string[]) => void;
  lockSeedingAndStartRound1: () => void;

  startRoundTimer: () => void;
  pauseRoundTimer: () => void;
  resetRoundTimer: () => void;
  adjustTimer: (deltaMs: number) => void;
  setRoundDuration: (ms: number) => void;
  setMatchScore: (matchId: string, scoreA: number, scoreB: number) => void;
  incrementScore: (matchId: string, side: 'A' | 'B', delta: number) => void;
  nominateTieWinner: (matchId: string, winnerId: string) => void;
  /** Swap the teams occupying two match slots in the current round (drag to
   *  re-assign courts). Each slot is a match id + side ('A' | 'B'). */
  swapMatchSlots: (
    a: { matchId: string; side: 'A' | 'B' },
    b: { matchId: string; side: 'A' | 'B' },
  ) => void;
  endRound: () => void;
  overrideNextAssignments: (assignments: PendingAssignment[]) => void;
  startNextRound: (overrideDurationMs?: number) => void;
  undoLastRound: () => void;
  endEvent: () => void;
  finishEventNow: () => void;
  resumeExcludedRound: () => void;
}

export type EventStore = State & Actions;

function defaultCourts(ladder: boolean): Court[] {
  return Array.from({ length: 7 }, (_, i) => {
    const position = i + 1;
    const isCentre = position === 7;
    return {
      id: newId(),
      position,
      name: isCentre ? 'Centre Court' : `Court ${position}`,
      // KoC (and Mexicano, where the top pair meet on the top court) use a
      // laddered value so the top court is worth more. For Americano / Round
      // Robin / Bracket, court assignment is just scheduling — equal points
      // keep it fair. The operator can still edit any value in Setup.
      pointValue: ladder ? position + 2 : 5,
    };
  });
}

function buildPlayer(name: string): Player {
  return { id: newId(), name: name.trim() };
}

function getCurrentRound(event: EventState): MainRound | null {
  if (event.rounds.length === 0) return null;
  return event.rounds[event.rounds.length - 1];
}

function buildMatchesFromAssignments(
  assignments: PendingAssignment[],
  courts: Court[],
): Match[] {
  return assignments.map((a) => {
    const court = courts.find((c) => c.id === a.courtId);
    if (!court) throw new Error(`Unknown court ${a.courtId}`);
    return {
      id: newId(),
      courtId: a.courtId,
      teamAId: a.teamAId,
      teamBId: a.teamBId,
      scoreA: 0,
      scoreB: 0,
      status: 'in-progress',
      resultEntered: false,
      pointValueAtTime: court.pointValue,
      ...(a.wave ? { wave: a.wave } : {}),
    };
  });
}

/**
 * Americano builds its fixtures from the active roster. When the operator
 * corrects the roster after starting the event, keep any not-yet-played
 * schedule in sync so spare courts are filled instead of showing valid teams
 * as resting.
 *
 * A live round is only rebuilt before its timer has ever started and while all
 * scores are still untouched. Once play begins, the current round is kept
 * stable and the new team joins from the following round.
 */
function refreshAmericanoSchedule(
  event: EventState,
  teams: Team[],
  formatConfig: Record<string, unknown>,
): EventState {
  const nextEvent: EventState = { ...event, teams, formatConfig };
  if (event.format !== 'americano') return nextEvent;

  const format = getFormat('americano');

  if (event.status === 'between-rounds') {
    const assignments = format.computeNextRound({
      rounds: event.rounds,
      teams,
      courts: event.courts,
      tieRule: event.settings.tieRule,
      config: formatConfig,
    });
    return { ...nextEvent, pendingAssignments: assignments };
  }

  if (event.status !== 'round-in-progress') return nextEvent;
  const current = getCurrentRound(event);
  const canRebuildCurrent =
    current !== null &&
    current.startedAt === undefined &&
    (current.currentWave ?? 0) === 0 &&
    current.matches.every(
      (match) =>
        match.scoreA === 0 &&
        match.scoreB === 0 &&
        match.tieBreakWinnerId === undefined,
    );
  if (!canRebuildCurrent || !current) return nextEvent;

  const completedRounds = event.rounds.slice(0, -1);
  const activeTeams = teams.filter((team) => team.active);
  const assignments =
    completedRounds.length === 0
      ? format.buildFirstRound({
          rankedTeamIds: activeTeams.map((team) => team.id),
          teams: activeTeams,
          courts: event.courts,
          config: formatConfig,
        })
      : format.computeNextRound({
          rounds: completedRounds,
          teams,
          courts: event.courts,
          tieRule: event.settings.tieRule,
          config: formatConfig,
        });

  const refreshedRound: MainRound = {
    ...current,
    matches: buildMatchesFromAssignments(assignments, event.courts),
    currentWave: undefined,
  };
  return { ...nextEvent, rounds: [...completedRounds, refreshedRound] };
}

/**
 * The old Zustand key is intentionally read-only after the catalog migration.
 * It remains available as an untouched rollback/import source, while all new
 * event bodies are persisted one-per-record in IndexedDB.
 */
const legacyReadOnlyStorage = {
  getItem(name: string): string | null {
    try {
      if (name !== LEGACY_EVENT_STORAGE_KEY) return null;
      const { event } = readLegacyBackup(globalThis.localStorage);
      // Only import the validated event, never arbitrary persisted store keys.
      return event ? JSON.stringify({ state: { event }, version: 1 }) : null;
    } catch {
      return null;
    }
  },
  setItem(_name: string, _value: string): void {
    // Deliberately preserve the exact legacy payload.
  },
  removeItem(_name: string): void {
    // Deliberately preserve the exact legacy payload.
  },
};

let applyingCatalogEvent = false;
let catalogInitializationPromise: Promise<void> | null = null;
let catalogPersistenceQueue: Promise<void> = Promise.resolve();
const failedLocalWrites = new Set<string>();
const deletedCatalogEventIds = new Set<string>();

/** True only while the active facade is being changed by catalog selection. */
export function isApplyingCatalogEvent(): boolean {
  return applyingCatalogEvent;
}

function enqueueCatalogOperation<T>(operation: () => Promise<T>): Promise<T> {
  const result = catalogPersistenceQueue
    .catch(() => {
      // A failed earlier write must not permanently block a later archive or
      // exact-id deletion.
    })
    .then(operation);
  // Keep a void tail for later operations while returning the caller's value.
  // Selection therefore participates in the same ordering as body writes:
  // a last-second edit to A cannot finish after selecting B and flip the
  // active-event pointer back to A.
  catalogPersistenceQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function eventStoreError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function replaceActiveEventFromCatalog(event: VersionedEventState | null): void {
  applyingCatalogEvent = true;
  try {
    useEventStore.setState({ event: event as EventState | null, lastError: null });
  } finally {
    applyingCatalogEvent = false;
  }
}

/** Apply a trusted cloud/cross-tab snapshot without treating it as a local edit. */
export function applyExternalEventToActiveFacade(event: VersionedEventState | null): void {
  replaceActiveEventFromCatalog(event);
}

async function initializeCatalogFacade(): Promise<void> {
  if (catalogInitializationPromise) return catalogInitializationPromise;

  const eventBeforeInitialization = useEventStore.getState().event;
  catalogInitializationPromise = (async () => {
    await useEventCatalogStore.getState().initialize();
    const activeEventId = useEventCatalogStore.getState().activeEventId;
    const storedEvent = activeEventId
      ? await useEventCatalogStore.getState().loadEvent(activeEventId)
      : null;

    // Never replace an event the operator/cloud sync changed while the
    // asynchronous IndexedDB read was in flight.
    if (useEventStore.getState().event === eventBeforeInitialization) {
      replaceActiveEventFromCatalog(storedEvent);
    }
  })()
    .catch((error) => {
      useEventStore.setState({ lastError: eventStoreError(error) });
      throw error;
    })
    .finally(() => {
      catalogInitializationPromise = null;
    });

  return catalogInitializationPromise;
}

async function selectCatalogEvent(id: string): Promise<VersionedEventState | null> {
  if (deletedCatalogEventIds.has(id)) return null;
  return enqueueCatalogOperation(async () => {
    if (deletedCatalogEventIds.has(id)) return null;
    await useEventCatalogStore.getState().initialize();
    const event = await useEventCatalogStore.getState().selectEvent(id);
    if (event) replaceActiveEventFromCatalog(event);
    return event;
  });
}

async function loadPinnedCatalogEvent(id: string): Promise<VersionedEventState | null> {
  if (deletedCatalogEventIds.has(id)) return null;
  return enqueueCatalogOperation(async () => {
    if (deletedCatalogEventIds.has(id)) return null;
    await useEventCatalogStore.getState().initialize();
    const event = await useEventCatalogStore.getState().loadEvent(id);
    if (event) replaceActiveEventFromCatalog(event);
    return event;
  });
}

/**
 * Queue-safe catalog upsert used by cloud and cross-tab synchronization.
 * Exact deletion marks the id synchronously, so a write that was already
 * waiting (or finishes just before the queued delete) cannot resurrect it.
 */
export async function saveEventToLocalCatalog(
  event: VersionedEventState,
  options: SaveCatalogEventOptions = {},
): Promise<boolean> {
  if (deletedCatalogEventIds.has(event.id)) return false;
  return enqueueCatalogOperation(async () => {
    if (deletedCatalogEventIds.has(event.id)) return false;
    await useEventCatalogStore.getState().initialize();
    await useEventCatalogStore.getState().saveEvent(event, options);
    return true;
  });
}

async function archiveCatalogEvent(id: string, archived = true): Promise<void> {
  await enqueueCatalogOperation(async () => {
    await useEventCatalogStore.getState().archiveEvent(id, archived);
    if (archived && useEventStore.getState().event?.id === id) {
      const nextId = useEventCatalogStore.getState().activeEventId;
      const nextEvent = nextId
        ? await useEventCatalogStore.getState().loadEvent(nextId)
        : null;
      replaceActiveEventFromCatalog(nextEvent);
    }
  });
}

export async function removeEventFromLocalCatalog(id: string): Promise<void> {
  // Mark immediately so a body write already scheduled by React cannot be
  // appended behind the deletion and recreate the record.
  deletedCatalogEventIds.add(id);
  await enqueueCatalogOperation(async () => {
    await useEventCatalogStore.getState().deleteLocalEvent(id);
    failedLocalWrites.delete(id);
    if (useEventStore.getState().event?.id === id) {
      const nextId = useEventCatalogStore.getState().activeEventId;
      const nextEvent = nextId
        ? await useEventCatalogStore.getState().loadEvent(nextId)
        : null;
      replaceActiveEventFromCatalog(nextEvent);
    }
  });
}

export const useEventStore = create<EventStore>()(
  persist(
    (set, get) => ({
      event: null,
      hydrated: false,
      lastError: null,

      setHydrated: (v) => set({ hydrated: v }),
      clearError: () => set({ lastError: null }),

      initializeCatalog: initializeCatalogFacade,
      selectEventById: selectCatalogEvent,
      loadPinnedEventById: loadPinnedCatalogEvent,
      archiveLocalEvent: archiveCatalogEvent,
      deleteLocalEvent: removeEventFromLocalCatalog,

      createEvent: (name, format) => {
        const fmt: TournamentFormatId = format ?? 'koc';
        const event: EventState = {
          id: newId(),
          name: name || 'Padel Night',
          venue: '',
          createdAt: Date.now(),
          status: 'setup',
          settings: { ...DEFAULT_SETTINGS },
          courts: defaultCourts(fmt === 'koc' || fmt === 'mexicano'),
          teams: [],
          rounds: [],
          format: fmt,
          // Round Robin gets a default group size so the setup picker
          // has somewhere to land. Other formats start with no config.
          formatConfig: fmt === 'round-robin' ? { groupSize: 4 } : {},
        };
        set({ event, lastError: null });
      },

      createAmericanoEvent: (name, pairingMode) => {
        const event = createAmericanoEventV2(name, pairingMode);
        set({ event: event as unknown as EventState, lastError: null });
      },

      createAmericanoEventV3: (name, pairingMode) => {
        const event = createAmericanoEventV3(name, pairingMode);
        set({ event: event as unknown as EventState, lastError: null });
      },

      setFormatConfig: (patch) => {
        const event = get().event;
        if (!event) return;
        set({
          event: {
            ...event,
            formatConfig: { ...(event.formatConfig ?? {}), ...patch },
          },
        });
      },

      resetEvent: () => set({ event: null, lastError: null }),

      loadEvent: (event) => set({ event: event as EventState, lastError: null }),

      addTeam: (input) => get().addTeams([input]),

      addTeams: (inputs) => {
        const event = get().event;
        if (!event) return;
        if (inputs.length === 0) return;
        if (isKocRosterLocked(event)) {
          set({ lastError: 'The KoC roster is locked after setup. Edit the existing team names for a substitution, or reset play before changing teams.' });
          return;
        }
        const existingRegistrationIds = new Set(
          event.teams
            .map((team) => team.signupRegistrationId)
            .filter((id): id is string => Boolean(id)),
        );
        const incomingRegistrationIds = new Set<string>();
        const uniqueInputs = inputs.filter(({ signupRegistrationId }) => {
          if (!signupRegistrationId) return true;
          if (
            existingRegistrationIds.has(signupRegistrationId)
            || incomingRegistrationIds.has(signupRegistrationId)
          ) return false;
          incomingRegistrationIds.add(signupRegistrationId);
          return true;
        });
        if (uniqueInputs.length === 0) return;
        if (uniqueInputs.some(({ player1, player2 }) => !player1.trim() || !player2.trim())) {
          set({ lastError: 'Both player names are required.' });
          return;
        }
        const createdAt = Date.now();
        const addedTeams: Team[] = uniqueInputs.map(({ name, player1, player2, signupPairKey, signupRegistrationId }, index) => ({
          id: newId(),
          name: name?.trim() || undefined,
          players: [buildPlayer(player1), buildPlayer(player2)],
          createdAt: createdAt + index,
          active: true,
          signupPairKey,
          signupRegistrationId,
        }));
        // Americano/Mexicano freeze their team pool in formatConfig.teams at
        // start. If the operator adds a team mid-event, append it to that pool
        // so it actually joins the next round's schedule (KoC reads the live
        // roster and needs no help; RR/Bracket lock the draw — see Setup copy).
        const cfg = event.formatConfig as { teams?: string[] };
        const joinsPool =
          (event.format === 'americano' || event.format === 'mexicano') &&
          event.status !== 'setup' &&
          Array.isArray(cfg.teams);
        const formatConfig = joinsPool
          ? { ...event.formatConfig, teams: [...(cfg.teams as string[]), ...addedTeams.map((team) => team.id)] }
          : event.formatConfig;
        const teams = [...event.teams, ...addedTeams];
        const restoredPairKeys = new Set(
          uniqueInputs.map(({ player1, player2, signupPairKey }) =>
            signupPairKey ?? rosterPairKey(player1, player2)),
        );
        const ignoredAutoSignupPairKeys = (event.settings.ignoredAutoSignupPairKeys ?? [])
          .filter((key) => !restoredPairKeys.has(key));
        const restoredRegistrationIds = new Set(
          uniqueInputs
            .map(({ signupRegistrationId }) => signupRegistrationId)
            .filter((id): id is string => Boolean(id)),
        );
        const ignoredAutoSignupRegistrationIds = (
          event.settings.ignoredAutoSignupRegistrationIds ?? []
        ).filter((id) => !restoredRegistrationIds.has(id));
        set({
          event: refreshAmericanoSchedule(
            {
              ...event,
              settings: {
                ...event.settings,
                ignoredAutoSignupPairKeys,
                ignoredAutoSignupRegistrationIds,
              },
            },
            teams,
            formatConfig as Record<string, unknown>,
          ),
          lastError: null,
        });
      },

      syncConfirmedSignupTeams: (registrations, capacity) => {
        const event = get().event;
        if (!event || event.status !== 'setup') return;

        const reconciliation = reconcileConfirmedSignupRoster({
          confirmedRegistrations: registrations,
          localTeams: event.teams,
          capacity,
        });
        const currentActiveRegistrationIds = event.teams
          .filter((team) => team.active)
          .map((team) => team.signupRegistrationId)
          .filter((id): id is string => Boolean(id));
        const orderChanged = currentActiveRegistrationIds.length
          !== reconciliation.orderedRegistrationIds.length
          || currentActiveRegistrationIds.some(
            (id, index) => id !== reconciliation.orderedRegistrationIds[index],
          );
        if (
          reconciliation.teamsToAdd.length === 0
          && reconciliation.teamUpdates.length === 0
          && reconciliation.importedTeamIdsToRemoveOrDeactivate.length === 0
          && !orderChanged
        ) return;

        const removals = new Set(reconciliation.importedTeamIdsToRemoveOrDeactivate);
        const knownRegistrationIds = new Set(
          registrations
            .filter((registration) => registration.status !== 'cancelled')
            .map((registration) => registration.id),
        );
        const updates = new Map(
          reconciliation.teamUpdates.map((update) => [update.teamId, update.patch]),
        );
        const retainedTeams = event.teams
          .filter((team) => {
            if (removals.has(team.id)) {
              return Boolean(
                team.signupRegistrationId
                && knownRegistrationIds.has(team.signupRegistrationId),
              );
            }
            if (
              !team.active
              && team.signupRegistrationId
              && !knownRegistrationIds.has(team.signupRegistrationId)
            ) return false;
            return true;
          })
          .map((team): Team => {
            const patch = updates.get(team.id);
            if (!patch) {
              return removals.has(team.id) ? { ...team, active: false } : team;
            }
            return {
              ...team,
              active: true,
              name: patch.name.trim() || undefined,
              players: [
                { ...team.players[0], name: patch.player1.trim() },
                { ...team.players[1], name: patch.player2.trim() },
              ],
              signupPairKey: patch.signupPairKey,
              signupRegistrationId: patch.signupRegistrationId,
            };
          });
        const createdAt = Date.now();
        const addedTeams: Team[] = reconciliation.teamsToAdd.map((input, index) => ({
          id: newId(),
          name: input.name?.trim() || undefined,
          players: [buildPlayer(input.player1), buildPlayer(input.player2)],
          createdAt: createdAt + index,
          active: true,
          signupPairKey: input.signupPairKey,
          signupRegistrationId: input.signupRegistrationId,
        }));
        const unsortedTeams = [...retainedTeams, ...addedTeams];
        const orderByRegistrationId = new Map(
          reconciliation.orderedRegistrationIds.map((id, index) => [id, index]),
        );
        const activeOrderedTeams = unsortedTeams
          .filter((team) => team.active)
          .sort((a, b) =>
            (orderByRegistrationId.get(a.signupRegistrationId ?? '') ?? Number.MAX_SAFE_INTEGER)
            - (orderByRegistrationId.get(b.signupRegistrationId ?? '') ?? Number.MAX_SAFE_INTEGER));
        const teams = [
          ...activeOrderedTeams,
          ...unsortedTeams.filter((team) => !team.active),
        ];
        const acceptedSignupPairKeys = new Set(
          teams
            .filter((team) => team.active && Boolean(team.signupRegistrationId))
            .map((team) => team.signupPairKey)
            .filter((key): key is string => Boolean(key)),
        );
        const ignoredAutoSignupPairKeys = (event.settings.ignoredAutoSignupPairKeys ?? [])
          .filter((key) => !acceptedSignupPairKeys.has(key));
        const acceptedSignupRegistrationIds = new Set(
          teams
            .filter((team) => team.active)
            .map((team) => team.signupRegistrationId)
            .filter((id): id is string => Boolean(id)),
        );
        const ignoredAutoSignupRegistrationIds = (
          event.settings.ignoredAutoSignupRegistrationIds ?? []
        ).filter((id) => !acceptedSignupRegistrationIds.has(id));

        set({
          event: {
            ...event,
            settings: {
              ...event.settings,
              ignoredAutoSignupPairKeys,
              ignoredAutoSignupRegistrationIds,
            },
            teams,
          },
          lastError: null,
        });
      },

      updateTeam: (id, patch) => {
        const event = get().event;
        if (!event) return;
        const teams = event.teams.map((t) => {
          if (t.id !== id) return t;
          const updated: Team = {
            ...t,
            name: patch.name === undefined ? t.name : patch.name.trim() || undefined,
            players: [
              patch.player1 !== undefined ? { ...t.players[0], name: patch.player1.trim() } : t.players[0],
              patch.player2 !== undefined ? { ...t.players[1], name: patch.player2.trim() } : t.players[1],
            ],
            signupPairKey: patch.signupPairKey === undefined ? t.signupPairKey : patch.signupPairKey,
            signupRegistrationId: patch.signupRegistrationId === undefined
              ? t.signupRegistrationId
              : patch.signupRegistrationId,
          };
          return updated;
        });
        set({ event: { ...event, teams } });
      },

      removeTeam: (id) => {
        const event = get().event;
        if (!event) return;
        if (isKocRosterLocked(event)) {
          set({ lastError: 'The KoC roster is locked after setup. Edit the existing team names for a substitution, or reset play before removing teams.' });
          return;
        }
        const removedTeam = event.teams.find((team) => team.id === id);
        const removedPairKey = removedTeam
          ? removedTeam.signupPairKey
            ?? rosterPairKey(removedTeam.players[0].name, removedTeam.players[1].name)
          : null;
        const ignoredAutoSignupPairKeys = removedPairKey
          ? Array.from(new Set([...(event.settings.ignoredAutoSignupPairKeys ?? []), removedPairKey]))
          : event.settings.ignoredAutoSignupPairKeys;
        const removedRegistrationId = removedTeam?.signupRegistrationId;
        const ignoredAutoSignupRegistrationIds = removedRegistrationId
          ? Array.from(new Set([
            ...(event.settings.ignoredAutoSignupRegistrationIds ?? []),
            removedRegistrationId,
          ]))
          : event.settings.ignoredAutoSignupRegistrationIds;
        const settings = {
          ...event.settings,
          ignoredAutoSignupPairKeys,
          ignoredAutoSignupRegistrationIds,
        };
        if (event.status === 'setup') {
          set({ event: { ...event, settings, teams: event.teams.filter((t) => t.id !== id) } });
        } else {
          set({
            event: {
              ...event,
              settings,
              teams: event.teams.map((t) => (t.id === id ? { ...t, active: false } : t)),
            },
          });
        }
      },

      reorderTeams: (orderedIds) => {
        const event = get().event;
        if (!event || orderedIds.length === 0) return;
        const positions = new Map(orderedIds.map((id, index) => [id, index]));
        const originalPositions = new Map(event.teams.map((team, index) => [team.id, index]));
        const teams = event.teams.slice().sort((a, b) => {
          const aPosition = positions.get(a.id);
          const bPosition = positions.get(b.id);
          if (aPosition !== undefined && bPosition !== undefined) return aPosition - bPosition;
          if (aPosition !== undefined) return -1;
          if (bPosition !== undefined) return 1;
          return (originalPositions.get(a.id) ?? 0) - (originalPositions.get(b.id) ?? 0);
        });
        set({ event: { ...event, teams } });
      },

      setPlayerAvatar: (teamId, playerIndex, avatar) => {
        const event = get().event;
        if (!event) return;
        const teams = event.teams.map((t) => {
          if (t.id !== teamId) return t;
          const players: [Player, Player] = [
            { ...t.players[0] },
            { ...t.players[1] },
          ];
          const next: Player = { ...players[playerIndex] };
          if (avatar === undefined) {
            delete next.avatar;
          } else {
            next.avatar = avatar;
          }
          players[playerIndex] = next;
          return { ...t, players };
        });
        set({ event: { ...event, teams } });
      },

      setPointsOverride: (teamId, value) => {
        const event = get().event;
        if (!event) return;
        const teams = event.teams.map((t) => {
          if (t.id !== teamId) return t;
          const next: Team = { ...t };
          if (value === undefined || Number.isNaN(value)) {
            delete next.pointsOverride;
          } else {
            next.pointsOverride = Math.max(0, Math.round(value));
          }
          return next;
        });
        set({ event: { ...event, teams } });
      },

      setCourts: (courts) => {
        const event = get().event;
        if (!event) return;
        if (isKocRosterLocked(event)) {
          set({ lastError: 'Court membership is locked after setup. Reset play before changing the courts.' });
          return;
        }
        const sorted = courts.slice().sort((a, b) => a.position - b.position);
        set({ event: { ...event, courts: sorted } });
      },

      reorderCourts: (orderedIdsTopFirst) => {
        const event = get().event;
        if (!event) return;
        if (isKocRosterLocked(event)) {
          set({ lastError: 'Court order is locked after setup.' });
          return;
        }
        if (orderedIdsTopFirst.length !== event.courts.length) {
          set({ lastError: 'Court reorder skipped: missing or extra courts.' });
          return;
        }
        const seen = new Set<string>();
        const courts: Court[] = [];
        const N = orderedIdsTopFirst.length;
        for (let i = 0; i < N; i++) {
          const id = orderedIdsTopFirst[i];
          if (seen.has(id)) {
            set({ lastError: 'Court reorder skipped: duplicate court id.' });
            return;
          }
          seen.add(id);
          const court = event.courts.find((c) => c.id === id);
          if (!court) {
            set({ lastError: 'Court reorder skipped: unknown court id.' });
            return;
          }
          // Top of list (i=0) gets the highest position (N), bottom (i=N-1) gets 1.
          courts.push({ ...court, position: N - i });
        }
        set({ event: { ...event, courts }, lastError: null });
      },

      renameCourt: (id, name) => {
        const event = get().event;
        if (!event) return;
        set({
          event: {
            ...event,
            courts: event.courts.map((c) => (c.id === id ? { ...c, name } : c)),
          },
        });
      },

      setCourtPoints: (id, pointValue) => {
        const event = get().event;
        if (!event) return;
        const value = Math.max(0, Math.round(pointValue));
        set({
          event: {
            ...event,
            courts: event.courts.map((c) => (c.id === id ? { ...c, pointValue: value } : c)),
          },
        });
      },

      addCourt: () => {
        const event = get().event;
        if (!event) return;
        if (isKocRosterLocked(event)) {
          set({ lastError: 'Court membership is locked after setup. Reset play before adding a court.' });
          return;
        }
        const next = event.courts.length + 1;
        const values = event.courts.map((c) => c.pointValue);
        // If the courts all share one value (equal-points formats), keep it
        // uniform; if they're laddered (KoC), continue the ladder at max+1.
        const uniform = values.length > 0 && values.every((v) => v === values[0]);
        const pointValue = uniform
          ? values[0]
          : values.reduce((m, v) => Math.max(m, v), 2) + 1;
        const court: Court = {
          id: newId(),
          position: next,
          name: `Court ${next}`,
          pointValue,
        };
        set({ event: { ...event, courts: [...event.courts, court] } });
      },

      removeCourt: (id) => {
        const event = get().event;
        if (!event) return;
        if (isKocRosterLocked(event)) {
          set({ lastError: 'Court membership is locked after setup. Reset play before removing a court.' });
          return;
        }
        const filtered = event.courts.filter((c) => c.id !== id);
        const renumbered = filtered
          .sort((a, b) => a.position - b.position)
          .map((c, i) => ({ ...c, position: i + 1 }));
        set({ event: { ...event, courts: renumbered } });
      },

      updateSettings: (patch) => {
        const event = get().event;
        if (!event) return;
        const changesTieRule = patch.tieRule !== undefined && patch.tieRule !== event.settings.tieRule;
        if (changesTieRule && !isSupportedTieRule(patch.tieRule!)) {
          set({ lastError: 'Split points is unavailable. Choose operator decisions, Team A wins, or replay.' });
          return;
        }
        const replacesLegacySplit = event.settings.tieRule === 'split-points' && patch.tieRule === 'operator-decides';
        if (changesTieRule && isKocTieRuleLocked(event) && !replacesLegacySplit) {
          set({ lastError: 'The tie rule is locked after main play begins so completed results stay unchanged.' });
          return;
        }
        const rounds = changesTieRule
          ? event.rounds.map((round) => round.completedAt && !round.tieRuleAtTime
            ? { ...round, tieRuleAtTime: event.settings.tieRule } : round)
          : event.rounds;
        set({ event: { ...event, rounds, settings: { ...event.settings, ...patch } }, lastError: null });
      },

      setEventName: (name) => {
        const event = get().event;
        if (!event) return;
        set({ event: { ...event, name } });
      },

      setEventVenue: (venue) => {
        const event = get().event;
        if (!event) return;
        set({ event: { ...event, venue } });
      },

      startQualifier: () => {
        const event = get().event;
        if (!event) return;
        if (event.status !== 'setup') {
          set({ lastError: 'Reset play before starting another qualifier.' });
          return;
        }
        if (!isSupportedTieRule(event.settings.tieRule)) {
          set({ lastError: 'Choose a supported tie rule before starting. Split points is unavailable.' });
          return;
        }
        const active = event.teams.filter((t) => t.active);
        if (active.length !== event.courts.length * 2) {
          set({
            lastError: `Need exactly ${event.courts.length * 2} teams (got ${active.length}).`,
          });
          return;
        }
        const seed = newSeed();
        // When the qualifier is timed, the target is in minutes and drives
        // the qualifier clock; otherwise fall back to the default round length.
        const qualifierDurationMs =
          event.settings.qualifierUnit === 'time'
            ? Math.max(1, event.settings.qualifierTarget ?? 10) * 60_000
            : event.settings.defaultRoundDurationMs;
        const qualifier = buildQualifierRound(
          event.teams,
          event.courts,
          seed,
          qualifierDurationMs,
        );
        set({
          event: { ...event, qualifier, status: 'qualifier' },
          lastError: null,
        });
      },

      skipQualifierToSeeding: () => {
        const event = get().event;
        if (!event) return;
        if (event.status !== 'setup') {
          set({ lastError: 'Reset play before creating new seedings.' });
          return;
        }
        if (!isSupportedTieRule(event.settings.tieRule)) {
          set({ lastError: 'Choose a supported tie rule before starting. Split points is unavailable.' });
          return;
        }
        const active = event.teams.filter((t) => t.active);
        if (active.length !== event.courts.length * 2) {
          set({
            lastError: `Need exactly ${event.courts.length * 2} teams (got ${active.length}).`,
          });
          return;
        }
        // Pair teams in their current order onto courts (descending position).
        // The operator can drag them around on the seeding screen before locking.
        const assignments = assignRankedTeamsToCourts(
          active.map((t) => t.id),
          event.courts,
        );
        set({
          event: {
            ...event,
            qualifier: undefined,
            pendingAssignments: assignments,
            status: 'seeding',
          },
          lastError: null,
        });
      },

      startQualifierTimer: () => {
        const event = get().event;
        if (!event?.qualifier) return;
        const q = event.qualifier;
        const now = Date.now();
        let next = q;
        if (!q.startedAt) {
          next = { ...q, startedAt: now, pausedAt: undefined };
        } else if (q.pausedAt !== undefined) {
          const pausedFor = now - q.pausedAt;
          next = { ...q, totalPausedMs: q.totalPausedMs + pausedFor, pausedAt: undefined };
        } else {
          return;
        }
        set({ event: { ...event, qualifier: next } });
      },

      pauseQualifierTimer: () => {
        const event = get().event;
        if (!event?.qualifier) return;
        const q = event.qualifier;
        if (!q.startedAt || q.pausedAt !== undefined) return;
        set({ event: { ...event, qualifier: { ...q, pausedAt: Date.now() } } });
      },

      resetQualifierTimer: () => {
        const event = get().event;
        if (!event?.qualifier) return;
        set({
          event: {
            ...event,
            qualifier: {
              ...event.qualifier,
              startedAt: undefined,
              pausedAt: undefined,
              totalPausedMs: 0,
            },
          },
        });
      },

      adjustQualifierTimer: (deltaMs) => {
        const event = get().event;
        if (!event?.qualifier) return;
        const next = Math.max(0, event.qualifier.durationMs + deltaMs);
        set({
          event: { ...event, qualifier: { ...event.qualifier, durationMs: next } },
        });
      },

      setQualifierEnabled: (enabled) => {
        const event = get().event;
        if (!event) return;
        const settings = { ...event.settings, qualifierEnabled: enabled };
        // Whether the KoC qualifier is used can only be meaningfully changed
        // before it has produced results. If the operator flips it after
        // starting (they navigated back to Setup while a qualifier/seeding was
        // in progress), snap the event back to 'setup' so the flow stays
        // consistent and the Setup start button works again. Any provisional
        // qualifier + assignments are discarded.
        if (event.status === 'qualifier' || event.status === 'seeding') {
          set({
            event: {
              ...event,
              settings,
              status: 'setup',
              qualifier: undefined,
              pendingAssignments: undefined,
            },
            lastError: null,
          });
        } else {
          set({ event: { ...event, settings } });
        }
      },

      setQualifierScore: (matchId, scoreA, scoreB) => {
        const event = get().event;
        if (!event?.qualifier) return;
        const matches = event.qualifier.matches.map((m) =>
          m.id === matchId ? { ...m, scoreA, scoreB, resultEntered: true } : m,
        );
        set({ event: { ...event, qualifier: { ...event.qualifier, matches } } });
      },

      confirmQualifierResults: () => {
        const event = get().event;
        if (!event?.qualifier) return;
        const active = event.teams.filter((team) => team.active);
        const qualifierIds = new Set(event.qualifier.matches.flatMap((match) => [match.teamAId, match.teamBId]));
        if (active.length !== event.courts.length * 2 || qualifierIds.size !== active.length
          || active.some((team) => !qualifierIds.has(team.id))) {
          set({ lastError: 'The roster no longer matches this qualifier. Reset play and prepare the qualifier again, or restore the original team slots.' });
          return;
        }
        const rule = {
          unit: event.settings.qualifierUnit ?? 'points',
          target: event.settings.qualifierTarget ?? 16,
        };
        for (const m of event.qualifier.matches) {
          if (rule.unit === 'time' && !m.resultEntered && m.scoreA === 0 && m.scoreB === 0) {
            set({ lastError: 'Enter or confirm every timed qualifier result, including an intentional 0–0.' });
            return;
          }
          const issue = validateQualifierScore(m.scoreA, m.scoreB, rule);
          if (issue) {
            set({ lastError: issue.message });
            return;
          }
        }
        const teamNameFor = (id: string) => {
          const t = event.teams.find((tt) => tt.id === id);
          if (!t) return id;
          return t.name ?? `${t.players[0].name} & ${t.players[1].name}`;
        };
        const ranked = rankTeamsByQualifier(event.qualifier, active, teamNameFor);
        const assignments = assignRankedTeamsToCourts(
          ranked.map((r) => r.teamId),
          event.courts,
        );
        set({
          event: {
            ...event,
            qualifier: { ...event.qualifier, completedAt: Date.now() },
            pendingAssignments: assignments,
            status: 'seeding',
          },
          lastError: null,
        });
      },

      reopenFromSeeding: () => {
        // The seeding "← Back" button. Reverts the event status so RouteGate
        // lets the operator return — either to the qualifier (to edit scores)
        // or to setup (if the qualifier was skipped).
        const event = get().event;
        if (!event || event.status !== 'seeding') return;
        if (event.qualifier) {
          set({
            event: {
              ...event,
              status: 'qualifier',
              pendingAssignments: undefined,
              // No longer "complete" while being edited; scores are kept.
              qualifier: { ...event.qualifier, completedAt: undefined },
            },
            lastError: null,
          });
        } else {
          set({
            event: { ...event, status: 'setup', pendingAssignments: undefined },
            lastError: null,
          });
        }
      },

      reorderSeeding: (orderedTeamIds) => {
        const event = get().event;
        if (!event) return;
        const assignments = assignRankedTeamsToCourts(orderedTeamIds, event.courts);
        set({ event: { ...event, pendingAssignments: assignments } });
      },

      lockSeedingAndStartRound1: () => {
        const event = get().event;
        if (!event?.pendingAssignments) return;
        if (event.status !== 'seeding' || event.rounds.length > 0) {
          set({ lastError: 'Seedings can only start the first round once.' });
          return;
        }
        const issues = validateAssignments(event.pendingAssignments, event.courts, event.teams);
        if (issues.length) {
          set({ lastError: issues.map((i) => i.message).join(' ') });
          return;
        }
        const matches = buildMatchesFromAssignments(event.pendingAssignments, event.courts);
        const round: MainRound = {
          id: newId(),
          index: 1,
          matches,
          durationMs: event.settings.defaultRoundDurationMs,
          totalPausedMs: 0,
        };
        set({
          event: {
            ...event,
            rounds: [...event.rounds, round],
            pendingAssignments: undefined,
            status: 'round-in-progress',
          },
          lastError: null,
        });
      },

      /**
       * Start a non-qualifier-style format (Round Robin today; Americano /
       * Mexicano / Bracket later) directly from setup into round 1. Skips
       * the qualifier + seeding flow entirely.
       */
      startTournament: () => {
        const event = get().event;
        if (!event) return;
        if (event.status !== 'setup') {
          set({ lastError: 'Tournament already started.' });
          return;
        }
        const format = getFormat(event.format);
        if (format.usesQualifier) {
          set({
            lastError:
              'This format needs a qualifier — use Start qualifier round.',
          });
          return;
        }
        const activeTeams = event.teams.filter((t) => t.active);
        if (activeTeams.length < 2) {
          set({ lastError: 'Need at least 2 teams to start.' });
          return;
        }

        // Round-Robin-specific: split teams into groups using the operator's
        // chosen groupSize, then derive the total rounds from the largest
        // group. Settings.roundsTotal gets overwritten so the DisplayScreen's
        // "Round X of Y" reads correctly without further format-awareness.
        let formatConfig = event.formatConfig ?? {};
        let roundsTotal = event.settings.roundsTotal;
        if (format.id === 'round-robin') {
          const groupSize = Number(
            (formatConfig as { groupSize?: number }).groupSize ?? 4,
          );
          if (groupSize < 2) {
            set({ lastError: 'Group size must be at least 2.' });
            return;
          }
          const groups = splitTeamsIntoGroups(
            activeTeams.map((t) => t.id),
            groupSize,
          );
          if (groups.some((g) => g.length < 2)) {
            const smallest = Math.min(...groups.map((g) => g.length));
            set({
              lastError: `${activeTeams.length} teams with a group size of ${groupSize} leaves a group of ${smallest} — that team would play no matches. Adjust the group size or the number of teams.`,
            });
            return;
          }
          formatConfig = { groupSize, groups };
          roundsTotal = Math.max(
            1,
            ...groups.map((g) => bergerRoundCount(g.length)),
          );
        } else if (format.id === 'americano' || format.id === 'mexicano') {
          // Freeze the team pool so the rotation (Americano) or running
          // ranking (Mexicano) sees a stable set of teams across all
          // rounds, even if teams get deactivated mid-event.
          formatConfig = {
            ...formatConfig,
            teams: activeTeams.map((t) => t.id),
          };
          // Keep the operator's chosen settings.roundsTotal — that's the
          // distinguishing feature of Americano/Mexicano vs. Round Robin.
        } else if (format.id === 'bracket') {
          // Bracket: order the teams per the operator's chosen seeding, then
          // size = next power of 2 ≥ count. Seed 1 (first in the ordered
          // list) gets the first bye when the field isn't a power of 2.
          // Total rounds is log2(bracketSize); we overwrite settings.roundsTotal
          // so the round counter reads "Round X of Y" correctly.
          const bcfg = formatConfig as {
            seedingSource?: 'entered' | 'random' | 'manual';
            seedOrder?: string[];
          };
          const activeIds = activeTeams.map((t) => t.id);
          let seeded: string[];
          if (bcfg.seedingSource === 'random') {
            seeded = activeIds.slice();
            for (let i = seeded.length - 1; i > 0; i--) {
              const j = Math.floor(Math.random() * (i + 1));
              [seeded[i], seeded[j]] = [seeded[j], seeded[i]];
            }
          } else if (bcfg.seedingSource === 'manual' && Array.isArray(bcfg.seedOrder)) {
            // Honour the manual order; reconcile against the current roster so
            // a team added/removed after seeding still ends up in the draw.
            const inOrder = bcfg.seedOrder.filter((id) => activeIds.includes(id));
            const missing = activeIds.filter((id) => !inOrder.includes(id));
            seeded = [...inOrder, ...missing];
          } else {
            seeded = activeIds; // 'entered' (default): roster order
          }
          const bracketSize = nextPowerOf2(seeded.length);
          const slots = buildBracketSlots(seeded, bracketSize);
          formatConfig = {
            bracketSize,
            slots,
            seedingSource: bcfg.seedingSource ?? 'entered',
          };
          roundsTotal = Math.max(1, bracketRoundCount(bracketSize));
        }

        try {
          const assignments = format.buildFirstRound({
            rankedTeamIds: activeTeams.map((t) => t.id),
            teams: activeTeams,
            courts: event.courts,
            config: formatConfig,
          });
          const matches = buildMatchesFromAssignments(assignments, event.courts);
          const round: MainRound = {
            id: newId(),
            index: 1,
            matches,
            durationMs: event.settings.defaultRoundDurationMs,
            totalPausedMs: 0,
          };
          set({
            event: {
              ...event,
              formatConfig,
              settings: { ...event.settings, roundsTotal },
              rounds: [round],
              pendingAssignments: undefined,
              status: 'round-in-progress',
            },
            lastError: null,
          });
        } catch (err) {
          set({
            lastError:
              err instanceof Error
                ? err.message
                : 'Could not start tournament.',
          });
        }
      },

      startRoundTimer: () => {
        const event = get().event;
        if (!event) return;
        const round = getCurrentRound(event);
        if (!round) return;
        const now = Date.now();
        let next: MainRound;
        if (!round.startedAt) {
          next = { ...round, startedAt: now, pausedAt: undefined };
        } else if (round.pausedAt !== undefined) {
          const pausedFor = now - round.pausedAt;
          next = {
            ...round,
            totalPausedMs: round.totalPausedMs + pausedFor,
            pausedAt: undefined,
          };
        } else {
          return;
        }
        const rounds = event.rounds.slice(0, -1).concat(next);
        set({ event: { ...event, rounds } });
      },

      pauseRoundTimer: () => {
        const event = get().event;
        if (!event) return;
        const round = getCurrentRound(event);
        if (!round?.startedAt || round.pausedAt !== undefined) return;
        const next: MainRound = { ...round, pausedAt: Date.now() };
        const rounds = event.rounds.slice(0, -1).concat(next);
        set({ event: { ...event, rounds } });
      },

      resetRoundTimer: () => {
        const event = get().event;
        if (!event) return;
        const round = getCurrentRound(event);
        if (!round) return;
        const next: MainRound = {
          ...round,
          startedAt: undefined,
          pausedAt: undefined,
          totalPausedMs: 0,
        };
        const rounds = event.rounds.slice(0, -1).concat(next);
        set({ event: { ...event, rounds } });
      },

      adjustTimer: (deltaMs) => {
        const event = get().event;
        if (!event) return;
        const round = getCurrentRound(event);
        if (!round) return;
        const next: MainRound = {
          ...round,
          durationMs: Math.max(0, round.durationMs + deltaMs),
        };
        const rounds = event.rounds.slice(0, -1).concat(next);
        set({ event: { ...event, rounds } });
      },

      setRoundDuration: (ms) => {
        const event = get().event;
        if (!event) return;
        const round = getCurrentRound(event);
        const clamped = Math.max(0, Math.round(ms));
        if (round) {
          const next: MainRound = { ...round, durationMs: clamped };
          const rounds = event.rounds.slice(0, -1).concat(next);
          set({
            event: {
              ...event,
              settings: { ...event.settings, defaultRoundDurationMs: clamped },
              rounds,
            },
          });
        } else {
          set({
            event: {
              ...event,
              settings: { ...event.settings, defaultRoundDurationMs: clamped },
            },
          });
        }
      },

      setMatchScore: (matchId, scoreA, scoreB) => {
        const event = get().event;
        if (!event || event.status !== 'round-in-progress') return;
        if (![scoreA, scoreB].every((score) => Number.isSafeInteger(score) && score >= 0)) {
          set({ lastError: 'Scores must be non-negative whole numbers.' });
          return;
        }
        const round = getCurrentRound(event);
        if (!round) return;
        const matches = round.matches.map((m) =>
          m.id === matchId
            ? {
                ...m,
                scoreA,
                scoreB,
                resultEntered: true,
              }
            : m,
        );
        const next = { ...round, matches };
        const rounds = event.rounds.slice(0, -1).concat(next);
        set({ event: { ...event, rounds } });
      },

      incrementScore: (matchId, side, delta) => {
        const event = get().event;
        if (!event || event.status !== 'round-in-progress') return;
        if (!Number.isSafeInteger(delta)) return;
        const round = getCurrentRound(event);
        if (!round) return;
        const matches = round.matches.map((m) => {
          if (m.id !== matchId) return m;
          const key = side === 'A' ? 'scoreA' : 'scoreB';
          const updated = Math.max(0, m[key] + delta);
          if (updated === m[key] || !Number.isSafeInteger(updated)) return m;
          return {
            ...m,
            [key]: updated,
            ...(m.resultEntered !== undefined || (side === 'A' ? m.scoreB === 0 && updated === 0 : m.scoreA === 0 && updated === 0)
              ? { resultEntered: true } : {}),
          };
        });
        const next = { ...round, matches };
        const rounds = event.rounds.slice(0, -1).concat(next);
        set({ event: { ...event, rounds } });
        hapticTick();
      },

      nominateTieWinner: (matchId, winnerId) => {
        const event = get().event;
        if (!event || event.status !== 'round-in-progress') return;
        const round = getCurrentRound(event);
        if (!round) return;
        const matches = round.matches.map((m) => {
          if (m.id !== matchId) return m;
          if (winnerId && winnerId !== m.teamAId && winnerId !== m.teamBId) return m;
          return { ...m, tieBreakWinnerId: winnerId || undefined, ...(winnerId ? { resultEntered: true } : {}) };
        });
        const next = { ...round, matches };
        const rounds = event.rounds.slice(0, -1).concat(next);
        set({ event: { ...event, rounds } });
      },

      endRound: () => {
        const event = get().event;
        if (!event || event.status !== 'round-in-progress') return;
        const round = getCurrentRound(event);
        if (!round) return;
        if (isKocEvent(event)) {
          const issues = validateAssignments(round.matches, event.courts, event.teams);
          const activeTeams = event.teams.filter((team) => team.active);
          const assignedCourts = new Set(round.matches.map((match) => match.courtId));
          if (!event.courts.length || round.matches.length !== event.courts.length
            || assignedCourts.size !== event.courts.length
            || activeTeams.length !== event.courts.length * 2 || issues.length) {
            set({ lastError: 'This round does not match the event’s teams and courts. Export a backup before resetting play and preparing the courts again.' });
            return;
          }
        }
        // Only the wave currently on court must be resolved — later waves are
        // still 0-0 (which reads as a tie) and earlier waves are already done.
        const currentWave = round.currentWave ?? 0;
        const maxWave = round.matches.reduce((mx, m) => Math.max(mx, m.wave ?? 0), 0);
        const waveMatches = round.matches.filter((m) => (m.wave ?? 0) === currentWave);
        const unentered = (currentWave === maxWave ? round.matches : waveMatches)
          .filter((match) => !isMatchResultEntered(match));
        if (!waveMatches.length || unentered.length) {
          set({ lastError: `Enter every court result before ending the round. ${unentered.length || 1} court result${unentered.length === 1 ? '' : 's'} still needed.` });
          return;
        }
        if (isKocEvent(event) && !isSupportedTieRule(event.settings.tieRule)) {
          set({ lastError: 'This event uses the retired Split points setting. Open Settings and use operator decisions before continuing. Historical results will stay unchanged.' });
          return;
        }
        const ties = unresolvedTies({ ...round, matches: waveMatches }, event.settings.tieRule);
        if (ties.length) {
          set({ lastError: `Resolve ${ties.length} tied match(es) before ending the round.` });
          return;
        }
        // More waves to play in this round → advance to the next wave on the
        // same courts with a fresh, unstarted timer. The round stays open.
        if (currentWave < maxWave) {
          const advanced: MainRound = {
            ...round,
            matches: round.matches.map((match) => (match.wave ?? 0) === currentWave ? { ...match, status: 'completed' as const } : match),
            currentWave: currentWave + 1,
            startedAt: undefined,
            pausedAt: undefined,
            totalPausedMs: 0,
          };
          set({
            event: { ...event, rounds: event.rounds.slice(0, -1).concat(advanced) },
            lastError: null,
          });
          return;
        }
        const completed: MainRound = {
          ...round,
          matches: round.matches.map((match) => ({ ...match, status: 'completed' })),
          tieRuleAtTime: event.settings.tieRule,
          completedAt: Date.now(),
        };
        const rounds = event.rounds.slice(0, -1).concat(completed);
        // Route through the format so other modes (Round Robin, Bracket,
        // …) can plug in. KoC behaviour is identical to the pre-refactor
        // codepath; getFormat falls back to KoC for legacy events with
        // no `format` field.
        const format = getFormat(event.format);
        const formatConfig = event.formatConfig ?? {};
        if (format.isComplete({ rounds, settings: event.settings, config: formatConfig })) {
          set({
            event: {
              ...event,
              rounds,
              pendingAssignments: undefined,
              status: 'complete',
              completionReason: 'scheduled',
            },
            lastError: null,
          });
          return;
        }
        const assignments = format.computeNextRound({
          rounds,
          teams: event.teams,
          courts: event.courts,
          tieRule: event.settings.tieRule,
          config: formatConfig,
        });
        set({
          event: {
            ...event,
            rounds,
            pendingAssignments: assignments,
            status: 'between-rounds',
          },
          lastError: null,
        });
      },

      overrideNextAssignments: (assignments) => {
        const event = get().event;
        if (!event) return;
        const issues = validateAssignments(assignments, event.courts, event.teams);
        if (issues.length) {
          set({ lastError: issues.map((i) => i.message).join(' ') });
          return;
        }
        set({ event: { ...event, pendingAssignments: assignments }, lastError: null });
      },

      startNextRound: (overrideDurationMs?: number) => {
        const event = get().event;
        if (!event?.pendingAssignments || event.status !== 'between-rounds') return;
        const issues = validateAssignments(event.pendingAssignments, event.courts, event.teams);
        if (issues.length) {
          set({ lastError: issues.map((i) => i.message).join(' ') });
          return;
        }
        const matches = buildMatchesFromAssignments(event.pendingAssignments, event.courts);
        const prev = event.rounds[event.rounds.length - 1];
        const durationMs =
          overrideDurationMs ??
          prev?.durationMs ??
          event.settings.defaultRoundDurationMs;
        const round: MainRound = {
          id: newId(),
          index: prev ? prev.index + 1 : 1,
          matches,
          durationMs: Math.max(0, Math.round(durationMs)),
          totalPausedMs: 0,
        };
        set({
          event: {
            ...event,
            rounds: [...event.rounds, round],
            pendingAssignments: undefined,
            status: 'round-in-progress',
          },
          lastError: null,
        });
      },

      undoLastRound: () => {
        const event = get().event;
        if (!event) return;
        if (event.rounds.length === 0) return;
        // Reopen on the round's LAST wave so a multi-wave round shows the
        // final set of matches (all scored) ready for correction.
        const lastWaveOf = (r: MainRound) =>
          r.matches.reduce((mx, m) => Math.max(mx, m.wave ?? 0), 0);
        const last = event.rounds[event.rounds.length - 1];
        if (last.completedAt && event.status === 'between-rounds') {
          const restored: MainRound = {
            ...last,
            completedAt: undefined,
            currentWave: lastWaveOf(last),
          };
          const rounds = event.rounds.slice(0, -1).concat(restored);
          set({
            event: {
              ...event,
              rounds,
              pendingAssignments: undefined,
              status: 'round-in-progress',
            },
            lastError: null,
          });
        } else if (event.status === 'round-in-progress' && event.rounds.length >= 2) {
          const prev = event.rounds[event.rounds.length - 2];
          const restored: MainRound = {
            ...prev,
            completedAt: undefined,
            currentWave: lastWaveOf(prev),
          };
          const rounds = event.rounds.slice(0, -2).concat(restored);
          set({
            event: {
              ...event,
              rounds,
              pendingAssignments: undefined,
              status: 'round-in-progress',
            },
            lastError: null,
          });
        }
      },

      swapMatchSlots: (a, b) => {
        const event = get().event;
        if (!event) return;
        const round = getCurrentRound(event);
        if (!round) return;
        const teamAt = (matchId: string, side: 'A' | 'B'): string | undefined => {
          const m = round.matches.find((mm) => mm.id === matchId);
          return m ? (side === 'A' ? m.teamAId : m.teamBId) : undefined;
        };
        const teamFromA = teamAt(a.matchId, a.side);
        const teamFromB = teamAt(b.matchId, b.side);
        if (teamFromA === undefined || teamFromB === undefined) return;
        if (teamFromA === teamFromB) return; // dropped on itself — no-op
        const setSlot = (m: Match, side: 'A' | 'B', teamId: string): Match => {
          const next: Match = { ...m, [side === 'A' ? 'teamAId' : 'teamBId']: teamId };
          // A nominated tie-break winner that's no longer one of the two
          // teams on this court is meaningless — clear it.
          if (
            next.tieBreakWinnerId &&
            next.tieBreakWinnerId !== next.teamAId &&
            next.tieBreakWinnerId !== next.teamBId
          ) {
            next.tieBreakWinnerId = undefined;
          }
          return next;
        };
        const matches = round.matches.map((m) => {
          let next = m;
          if (m.id === a.matchId) next = setSlot(next, a.side, teamFromB);
          if (m.id === b.matchId) next = setSlot(next, b.side, teamFromA);
          return next;
        });
        const nextRound = { ...round, matches };
        const rounds = event.rounds.slice(0, -1).concat(nextRound);
        set({ event: { ...event, rounds }, lastError: null });
      },

      resumeExcludedRound: () => {
        const event = get().event;
        if (!event || !canResumeExcludedRound(event)) {
          set({ lastError: 'This unfinished round cannot be resumed safely. Later play or the roster changed. Export the event before reviewing its results.' });
          return;
        }
        const last = event.rounds[event.rounds.length - 1];
        const restored = { ...last };
        delete restored.excludedReason;
        const activeEvent = { ...event };
        delete activeEvent.completionReason;
        set({
          event: {
            ...activeEvent,
            status: 'round-in-progress',
            pendingAssignments: undefined,
            rounds: event.rounds.slice(0, -1).concat({
              ...restored,
              ...(last.startedAt ? { pausedAt: last.pausedAt ?? Date.now() } : {}),
            }),
          },
          lastError: null,
        });
      },

      endEvent: () => {
        get().finishEventNow();
      },

      finishEventNow: () => {
        // Early finish includes only completed rounds. Partial scores remain
        // excluded, matching the explicit confirmation shown to the operator.
        const event = get().event;
        if (!event) return;
        if (event.status === 'complete') return;
        const round = getCurrentRound(event);
        let rounds = event.rounds;
        if (round && !round.completedAt) {
          rounds = event.rounds.slice(0, -1).concat({
            ...round,
            excludedReason: 'ended-early',
            ...(round.startedAt ? { pausedAt: round.pausedAt ?? Date.now() } : {}),
          });
        }
        set({
          event: {
            ...event,
            rounds,
            pendingAssignments: undefined,
            status: 'complete',
            completionReason: hasCompletedResults({ ...event, rounds }) ? 'early' : 'no-results',
          },
          lastError: null,
        });
      },
    }),
    {
      name: STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() => legacyReadOnlyStorage),
      onRehydrateStorage: () => (state) => {
        // Mark hydrated whether or not load succeeded.
        if (state) state.hydrated = true;
        const initial = state?.event;
        // Synchronous storage can finish before the exported store exists.
        void Promise.resolve().then(() => {
          if (!state) useEventStore.getState().setHydrated(true);
          if (state && useEventStore.getState().event !== initial) return;
          return initializeCatalogFacade();
        }).catch(() => {
          // The helper records a user-visible store error. Keep hydration
          // non-blocking so an IndexedDB failure cannot blank the app.
        });
      },
      partialize: (state) => ({ event: state.event }),
    },
  ),
);

// Preserve the existing active-event facade: every immutable event mutation
// is queued into the per-event repository. Queueing guarantees that a slower
// earlier IndexedDB write cannot overwrite a newer mutation.
useEventStore.subscribe((state, previousState) => {
  if (
    applyingCatalogEvent
    || state.event === previousState.event
    || state.event === null
  ) return;

  const eventSnapshot = state.event;
  if (deletedCatalogEventIds.has(eventSnapshot.id)) return;
  void enqueueCatalogOperation(async () => {
      if (deletedCatalogEventIds.has(eventSnapshot.id)) return;
      await useEventCatalogStore.getState().initialize();
      await useEventCatalogStore.getState().saveEvent(eventSnapshot);
      failedLocalWrites.delete(eventSnapshot.id);
    })
    .catch((error) => {
      failedLocalWrites.add(eventSnapshot.id);
      if (useEventStore.getState().event?.id === eventSnapshot.id) {
        useEventStore.setState({ lastError: eventStoreError(error) });
      }
    });
});

/** Await all catalog writes already queued by active-event mutations. */
export async function flushEventCatalogPersistence(): Promise<void> {
  await catalogPersistenceQueue;
  // The internal queue absorbs errors to keep later writes running. A
  // sign-out or refresh barrier must surface those failures to its caller.
  if (hasUnsavedLocalEvents()) throw new Error('Some event changes could not be saved on this device.');
}

export function hasUnsavedLocalEvents(): boolean {
  return failedLocalWrites.size > 0;
}
