import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cloud = vi.hoisted(() => {
  type Result = { data: unknown[]; error: { message: string } | null };
  let eventResult: Result = { data: [], error: null };
  let tombstoneResult: Result = { data: [], error: null };
  let eventQueryImpl: () => Promise<Result> = async () => eventResult;
  let rpcImpl: (id: string) => Promise<{ data: unknown; error: { message: string } | null }> =
    async () => ({ data: new Date().toISOString(), error: null });
  let upsertImpl: (row: Record<string, unknown>) => Promise<{ error: { message: string } | null }> =
    async () => ({ error: null });
  const upserts: Record<string, unknown>[] = [];
  const rpcs: string[] = [];
  const handlers = new Map<string, (payload: unknown) => void>();
  const serverRows = new Map<string, Record<string, unknown>>();
  const receipts = new Map<string, { payload: string; revision: string }>();
  const saveRequests: Array<Record<string, unknown>> = [];
  let failAfterCommit = false;

  const channel = {
    on: (
      _kind: string,
      filter: { table?: string },
      handler: (payload: unknown) => void,
    ) => {
      if (filter.table) handlers.set(filter.table, handler);
      return channel;
    },
    subscribe: () => channel,
    unsubscribe: async () => 'ok',
  };

  const client = {
    channel: () => channel,
    from: (table: string) => ({
      select: () => ({
        eq: () => table === 'events'
          ? { order: async () => {
            const result = await eventQueryImpl();
            for (const raw of result.data) { const row = raw as Record<string, unknown>; serverRows.set(String(row.id), row); }
            return result;
          } }
          : Promise.resolve(tombstoneResult),
      }),
      upsert: async (row: Record<string, unknown>) => {
        upserts.push(row);
        return upsertImpl(row);
      },
    }),
    rpc: async (name: string, args: { p_event_id: string; p_state?: unknown; p_base_revision?: string; p_request_id?: string }) => {
      if (name === 'organizer_save_legacy_event') {
        saveRequests.push({ ...args });
        const payload = JSON.stringify({base: args.p_base_revision, state: args.p_state});
        const receipt = receipts.get(String(args.p_request_id));
        let row = serverRows.get(args.p_event_id);
        if (!row && args.p_base_revision !== '0') return {data:{status:'deleted'},error:null};
        if (receipt) {
          if (receipt.payload !== payload) return {data:null,error:{message:'Request reused for different payload'}};
          return { data: {status:'replayed',state:row?.state,revision:String(row?.revision ?? 1),committedRevision:receipt.revision,updatedAt:row?.updated_at}, error:null };
        }
        if (String(row?.revision ?? 0) !== args.p_base_revision) return {data:{status:'conflict',state:row?.state,revision:String(row?.revision)},error:null};
        const write = { id: args.p_event_id, state: args.p_state };
        upserts.push(write);
        const result = await upsertImpl(write);
        if (result.error) return { data:null, error:result.error };
        row = serverRows.get(args.p_event_id);
        if (String(row?.revision ?? 0) !== args.p_base_revision) return {data:{status:'conflict',state:row?.state,revision:String(row?.revision)},error:null};
        const revision=String(Number(row?.revision ?? 0)+1);
        const updated_at=new Date().toISOString();
        serverRows.set(args.p_event_id,{id:args.p_event_id,state:args.p_state,revision,updated_at});
        eventResult = {data:Array.from(serverRows.values()),error:null};
        receipts.set(String(args.p_request_id),{payload,revision});
        if (failAfterCommit) { failAfterCommit=false; return {data:null,error:{message:'Network response lost after commit'}}; }
        return {data:{status:'applied',state:args.p_state,revision,committedRevision:revision,updatedAt:updated_at},error:null};
      }
      rpcs.push(args.p_event_id);
      return rpcImpl(args.p_event_id);
    },
  };

  return {
    client,
    upserts,
    rpcs,
    saveRequests,
    reset() {
      eventResult = { data: [], error: null };
      tombstoneResult = { data: [], error: null };
      eventQueryImpl = async () => eventResult;
      rpcImpl = async () => ({ data: new Date().toISOString(), error: null });
      upsertImpl = async () => ({ error: null });
      upserts.length = 0;
      rpcs.length = 0;
      handlers.clear();
      serverRows.clear(); receipts.clear(); saveRequests.length=0; failAfterCommit=false;
    },
    setEvents(data: unknown[]) {
      eventResult = { data, error: null };
      serverRows.clear();
      for (const raw of data) { const row=raw as Record<string,unknown>; serverRows.set(String(row.id),row); }
    },
    setEventsError(message: string) {
      eventResult = { data: [], error: { message } };
    },
    setEventQueryImpl(impl: () => Promise<Result>) {
      eventQueryImpl = impl;
    },
    setTombstones(data: unknown[]) {
      tombstoneResult = { data, error: null };
    },
    setUpsertImpl(impl: typeof upsertImpl) {
      upsertImpl = impl;
    },
    loseNextAcknowledgement() { failAfterCommit=true; },
    setRpcImpl(impl: typeof rpcImpl) {
      rpcImpl = impl;
    },
    emit(table: string, payload: unknown) {
      const row=(payload as {new?: Record<string,unknown>}).new;
      if(table==='events' && row?.id) {
        serverRows.set(String(row.id),row);
        eventResult = {data:Array.from(serverRows.values()),error:null};
      }
      handlers.get(table)?.(payload);
    },
  };
});

const americanoCloud = vi.hoisted(() => ({
  save: vi.fn(),
  saveV3: vi.fn(),
  remove: vi.fn(),
}));

vi.mock('@/lib/supabase', () => ({ supabase: cloud.client }));
vi.mock('@/lib/americanoV2', () => ({
  saveAmericanoEventV2: americanoCloud.save,
  deleteAmericanoEventV2: americanoCloud.remove,
}));
vi.mock('@/lib/americanoV3', () => ({ saveAmericanoEventV3: americanoCloud.saveV3 }));

import {
  applyStorageBroadcast,
  deleteCloudEvent,
  flushCloudSync,
  flushCloudEvent,
  markLocalEventMutation,
  startCloudSync,
  stopCloudSync,
  useCloudSyncStatus,
  retryCloudSync,
  resolveCloudSyncConflict,
  getCloudSyncDraft,
} from '@/store/cloudSync';
import { useEventCatalogStore } from '@/store/eventCatalog';
import {
  listLocalEventRecords,
  removeLocalEventRecord,
  saveLocalEventRecord,
} from '@/store/eventRepository';
import { applyExternalEventToActiveFacade, useEventStore } from '@/store/eventStore';
import { DEFAULT_SETTINGS, type EventState } from '@/types/domain';
import { americanoV2Fixture } from '@/tests/americanoV2Fixtures';
import { createAmericanoEventV3 } from '@/logic/americanoV3/runtime';

function eventFixture(id: string, name: string): EventState {
  return {
    id,
    name,
    venue: '',
    createdAt: 1_700_000_000_000,
    status: 'setup',
    settings: { ...DEFAULT_SETTINGS },
    courts: [],
    teams: [],
    rounds: [],
    format: 'koc',
    formatConfig: {},
  };
}

function remoteRow(event: EventState, at = '2026-08-29T10:00:00.000Z', revision = '1') {
  return { id: event.id, state: event, updated_at: at, revision };
}

async function saveLocal(event: EventState, updatedAt = 1_700_000_000_000) {
  await saveLocalEventRecord({
    id: event.id,
    state: event,
    createdAt: event.createdAt,
    updatedAt,
    archivedAt: null,
  });
}

async function settle(turns = 30): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

describe('event-scoped cloud sync', () => {
  it('keeps an unmatched saved marker paused during explicit flush',async()=>{
    const original=eventFixture('wrong-flush','Original');
    const unrelated=eventFixture('other-id','Unrelated');
    await saveLocal(original);applyExternalEventToActiveFacade(original);
    cloud.setEvents([remoteRow(original,undefined,'1')]);
    localStorage.setItem('koc-cloud-sync-v3:owner',JSON.stringify({
      dirtyById:{[original.id]:{fingerprint:JSON.stringify(unrelated),changedAt:Date.now(),baseRevision:'1',lineageId:'bad-id'}}
    }));
    startCloudSync('owner');await settle(150);
    expect((await flushCloudSync()).ok).toBe(false);
    expect(cloud.saveRequests).toHaveLength(0);
  });

  it('does not apply a recovered body to the active event after the account changes during its local write',async()=>{
    const original=eventFixture('account-switch-restore','Original');
    const edited={...original,name:'Owner pending'};
    await saveLocal(original);applyExternalEventToActiveFacade(original);
    localStorage.setItem('koc-cloud-sync-v3:owner',JSON.stringify({
      dirtyById:{[original.id]:{fingerprint:JSON.stringify(edited),changedAt:Date.now(),baseRevision:'0',lineageId:'crash'}}
    }));
    const state=useEventCatalogStore.getState(),save=state.saveEvent;
    let finishWrite!:()=>void;
    const writing=new Promise<void>(done=>{finishWrite=done});
    const saving=vi.spyOn(state,'saveEvent').mockImplementationOnce(async(event,options)=>{
      await writing;return save(event,options);
    });
    startCloudSync('owner');await settle(100);expect(saving).toHaveBeenCalledOnce();
    startCloudSync('different-owner');await settle(100);
    finishWrite();await settle(250);await vi.advanceTimersByTimeAsync(4000);await settle(100);
    expect(cloud.saveRequests).toHaveLength(0);
    expect(useEventStore.getState().event?.name).toBe('Original');
    expect(useCloudSyncStatus.getState().pendingEventIds).toEqual([]);
    expect(localStorage.getItem('koc-cloud-sync-v3:owner')).toContain('Owner pending');
    saving.mockRestore();
  });

  it('recovers the durable edit after an initial cloud download fails',async()=>{
    const original=eventFixture('existing-failed-pull','Original');
    const edited={...original,name:'Pending after failed pull'};
    await saveLocal(original); applyExternalEventToActiveFacade(original);
    cloud.setEvents([remoteRow(original,undefined,'1')]);
    cloud.setEventsError('network unavailable');
    localStorage.setItem('koc-cloud-sync-v3:owner',JSON.stringify({
      dirtyById:{[original.id]:{fingerprint:JSON.stringify(edited),changedAt:Date.now(),baseRevision:'1',lineageId:'crash'}},
      legacyRevisionsById:{[original.id]:'1'}
    }));
    startCloudSync('owner');await settle(200);
    await vi.advanceTimersByTimeAsync(4000);await settle(100);
    expect(cloud.saveRequests).toHaveLength(1);
    expect(cloud.saveRequests[0]?.p_state).toMatchObject({name:'Pending after failed pull'});
    expect(useEventStore.getState().event?.name).toBe('Pending after failed pull');
  });
  it('preserves an existing event edited during the delayed initial cloud download',async()=>{
    const original=eventFixture('existing-delayed','Original');
    await saveLocal(original); applyExternalEventToActiveFacade(original);
    let finishPull!:(value:{data:unknown[];error:null})=>void;
    localStorage.setItem('koc-cloud-sync-v3:owner',JSON.stringify({legacyRevisionsById:{[original.id]:'1'}}));
    cloud.setEventQueryImpl(()=>new Promise(done=>{finishPull=done}));
    startCloudSync('owner');await settle(100);
    useEventStore.setState({event:{...original,name:'New while downloading'}});
    finishPull({data:[remoteRow(original,undefined,'1')],error:null});
    await settle(200);await vi.advanceTimersByTimeAsync(4000);await settle(100);
    expect(cloud.saveRequests).toHaveLength(1);
    expect(cloud.saveRequests[0]?.p_state).toMatchObject({name:'New while downloading'});
    expect(useCloudSyncStatus.getState().pendingEventIds).toEqual([]);
  });
  it('keeps a restored older revision as a conflict when another device advanced the server',async()=>{
    const original=eventFixture('restarted-conflict','Original');
    const edited={...original,name:'Pending local'};
    await saveLocal(original); applyExternalEventToActiveFacade(original);
    cloud.setEvents([remoteRow({...original,name:'Other device'},undefined,'2')]);
    localStorage.setItem('koc-cloud-sync-v3:owner',JSON.stringify({
      dirtyById:{[original.id]:{fingerprint:JSON.stringify(edited),changedAt:Date.now(),baseRevision:'1',lineageId:'crash'}},
      legacyRevisionsById:{[original.id]:'1'}
    }));
    startCloudSync('owner');await settle(150);await vi.advanceTimersByTimeAsync(4000);await settle(100);
    expect(cloud.saveRequests).toHaveLength(1);expect(cloud.upserts).toHaveLength(0);
    expect(useCloudSyncStatus.getState().conflicts).toHaveLength(1);
    expect(getCloudSyncDraft(original.id)?.name).toBe('Pending local');
  });
  it('does not replace an explicit conflicting draft during restart',async()=>{
    const original=eventFixture('explicit-restart-conflict','Original');
    const edited={...original,name:'Explicit pending draft'};
    await saveLocal(original); applyExternalEventToActiveFacade(original);
    cloud.setEvents([remoteRow(original,undefined,'2')]);
    localStorage.setItem('koc-cloud-sync-v3:owner',JSON.stringify({
      dirtyById:{[original.id]:{fingerprint:JSON.stringify(edited),changedAt:Date.now(),baseRevision:'1',lineageId:'crash'}},
      conflictsById:{[original.id]:{eventId:original.id,name:edited.name,message:'Review conflict',deleted:false,localFingerprint:JSON.stringify(edited)}}
    }));
    startCloudSync('owner');await settle(150);await vi.advanceTimersByTimeAsync(4000);await settle(100);
    expect(cloud.saveRequests).toHaveLength(0);
    expect(getCloudSyncDraft(original.id)?.name).toBe('Explicit pending draft');
  });
  it('does not upload a marker containing another event body',async()=>{
    const original=eventFixture('wrong-marker-event','Original');
    const unrelated=eventFixture('different-id','Unrelated');
    await saveLocal(original);applyExternalEventToActiveFacade(original);
    cloud.setEvents([remoteRow(original,undefined,'1')]);
    localStorage.setItem('koc-cloud-sync-v3:owner',JSON.stringify({
      dirtyById:{[original.id]:{fingerprint:JSON.stringify(unrelated),changedAt:Date.now(),baseRevision:'1',lineageId:'bad-id'}}
    }));
    startCloudSync('owner');await settle(150);await vi.advanceTimersByTimeAsync(4000);await settle(100);
    expect(cloud.saveRequests).toHaveLength(0);
    expect(useEventStore.getState().event?.name).toBe('Original');
    expect(useCloudSyncStatus.getState().error).toMatch(/unreadable|different event/);
    expect(localStorage.getItem('koc-cloud-sync-v3:owner')).toContain('different-id');
  });

  it('retains a durable pending edit after restart when the event already exists remotely',async()=>{
    const original=eventFixture('existing-restart','Original');
    const edited={...original,name:'Pending newer name'};
    await saveLocal(original);
    applyExternalEventToActiveFacade(original);
    cloud.setEvents([remoteRow(original,undefined,'1')]);
    localStorage.setItem('koc-cloud-sync-v3:owner',JSON.stringify({
      dirtyById:{[original.id]:{fingerprint:JSON.stringify(edited),changedAt:Date.now(),baseRevision:'1',lineageId:'crash'}},
      legacyRevisionsById:{[original.id]:'1'}
    }));
    startCloudSync('owner');await settle(150);
    await vi.advanceTimersByTimeAsync(4000);await settle(100);
    expect(cloud.saveRequests).toHaveLength(1);
    expect(cloud.saveRequests[0]?.p_state).toMatchObject({name:'Pending newer name'});
    expect(useCloudSyncStatus.getState().pendingEventIds).toEqual([]);
    expect(useEventStore.getState().event?.name).toBe('Pending newer name');
  });

  it('restores a durable new-event draft when its first catalog write never committed', async () => {
    const recovered = eventFixture('new-missing-record', 'Durable new event');
    localStorage.setItem('koc-cloud-sync-v3:owner', JSON.stringify({dirtyById:{[recovered.id]:{
      fingerprint:JSON.stringify(recovered),changedAt:Date.now(),baseRevision:'0',lineageId:'durable-draft',
    }}}));
    startCloudSync('owner');
    await settle(150);
    await vi.advanceTimersByTimeAsync(4000);
    await settle(100);
    expect(cloud.saveRequests.length).toBe(1);
    expect(cloud.saveRequests[0]?.p_state).toMatchObject({id:recovered.id,name:'Durable new event'});
    expect((await listLocalEventRecords()).find(row=>row.id===recovered.id)?.state.name).toBe('Durable new event');
    expect(useCloudSyncStatus.getState().pendingEventIds).toEqual([]);
  });
  it('keeps edits made while restoring a durable pending body to the catalog', async () => {
    const original = eventFixture('new-edit-during-restore', 'Before edit');
    const recovered = { ...original, name: 'Durable pending edit' };
    await saveLocal(original);
    applyExternalEventToActiveFacade(original);
    localStorage.setItem('koc-cloud-sync-v3:owner', JSON.stringify({dirtyById:{[original.id]:{
      fingerprint:JSON.stringify(recovered),changedAt:Date.now(),baseRevision:'0',lineageId:'durable-draft',
    }}}));
    const state = useEventCatalogStore.getState();
    const save = state.saveEvent;
    let finishWrite!: () => void;
    const write = new Promise<void>(done=>{finishWrite=done;});
    const saving = vi.spyOn(state,'saveEvent').mockImplementationOnce(async (event, options) => {
      await write;
      return save(event, options);
    });
    startCloudSync('owner');
    await settle(100);
    expect(saving).toHaveBeenCalledOnce();
    useEventStore.setState({event:{...original,name:'Edited while recovering'}});
    finishWrite();
    await settle(200);
    await vi.advanceTimersByTimeAsync(4000);
    await settle(100);
    expect(cloud.saveRequests.length).toBe(1);
    expect(cloud.saveRequests[0]?.p_state).toMatchObject({name:'Edited while recovering'});
    expect(useEventStore.getState().event?.name).toBe('Edited while recovering');
    expect((await listLocalEventRecords()).find(row=>row.id===original.id)?.state.name).toBe('Edited while recovering');
    expect(useCloudSyncStatus.getState().pendingEventIds).toEqual([]);
    saving.mockRestore();
  });
  it('recovers a durable dirty body when the catalog and active facade are older after restart', async () => {
    const original = eventFixture('new-restarted', 'Before edit');
    const edited = { ...original, name: 'Durable pending edit' };
    await saveLocal(original);
    useEventStore.setState({ event: original });
    localStorage.setItem('koc-cloud-sync-v3:owner', JSON.stringify({dirtyById:{[original.id]:{
      fingerprint:JSON.stringify(edited),changedAt:Date.now(),baseRevision:'0',lineageId:'durable-draft',
    }}}));
    startCloudSync('owner');
    await settle(150);
    await vi.advanceTimersByTimeAsync(4000);
    await settle(100);
    expect(cloud.saveRequests.length).toBe(1);
    expect(cloud.saveRequests[0]?.p_state).toMatchObject({name:'Durable pending edit'});
    expect(useCloudSyncStatus.getState().pendingEventIds).toEqual([]);
    expect(useEventStore.getState().event?.name).toBe('Durable pending edit');
    expect((await listLocalEventRecords()).find(row=>row.id===original.id)?.state.name).toBe('Durable pending edit');
  });
  it('keeps a newer dirty body when the active facade becomes stale during pull', async () => {
    const original = eventFixture('new-stale-active', 'Before edit');
    await saveLocal(original);
    useEventStore.setState({ event: original });
    let finishPull!: (value: {data: unknown[]; error: null}) => void;
    cloud.setEventQueryImpl(() => new Promise(done => { finishPull = done; }));
    startCloudSync('owner');
    await settle(100);
    const edited = { ...original, name: 'Edited during pull' };
    useEventStore.setState({ event: edited });
    await settle(100);
    applyExternalEventToActiveFacade(original);
    finishPull({data:[],error:null});
    await settle(150);
    await vi.advanceTimersByTimeAsync(4000);
    await settle(100);
    expect(cloud.saveRequests.length).toBe(1);
    expect(cloud.saveRequests[0]?.p_state).toMatchObject({name:'Edited during pull'});
    expect(useCloudSyncStatus.getState().pendingEventIds).toEqual([]);
  });
  it('preserves a new-event dirty body after selecting another event during pull', async () => {
    const original = eventFixture('new-nonactive', 'Before edit');
    const other = eventFixture('other-active', 'Other event');
    await saveLocal(original);
    await saveLocal(other);
    useEventStore.setState({ event: original });
    let finishPull!: (value: {data: unknown[]; error: null}) => void;
    cloud.setEventQueryImpl(() => new Promise(done => { finishPull = done; }));
    startCloudSync('owner');
    await settle(100);
    useEventStore.setState({ event: { ...original, name: 'Edited during pull' } });
    await settle(100);
    applyExternalEventToActiveFacade(other);
    finishPull({data:[],error:null});
    await settle(150);
    await vi.advanceTimersByTimeAsync(4000);
    await settle(100);
    expect(cloud.saveRequests.length).toBe(1);
    expect(cloud.saveRequests[0]?.p_state).toMatchObject({id:original.id,name:'Edited during pull'});
    expect(useCloudSyncStatus.getState().pendingEventIds).toEqual([]);
    expect(useEventStore.getState().event?.id).toBe(other.id);
  });
  it('preserves edits to a new event while the initial pull is pending', async () => {
    const original = eventFixture('a-new', 'Before edit');
    await saveLocal(original);
    useEventStore.setState({ event: original });
    let finishPull!: (value: {data: unknown[]; error: null}) => void;
    cloud.setEventQueryImpl(() => new Promise(done => { finishPull = done; }));
    startCloudSync('owner');
    await settle(100);
    const edited = { ...original, name: 'Edited during pull' };
    useEventStore.setState({ event: edited });
    await settle(100);
    finishPull({data:[],error:null});
    await settle(150);
    await vi.advanceTimersByTimeAsync(1000);
    await settle(100);
    await vi.advanceTimersByTimeAsync(3000);
    await settle(100);
    expect(cloud.saveRequests.length).toBe(1);
    expect(cloud.saveRequests[0]?.p_state).toMatchObject({name:'Edited during pull'});
    expect(useCloudSyncStatus.getState().pendingEventIds).toEqual([]);
  });
  beforeEach(async () => {
    vi.useFakeTimers();
    stopCloudSync();
    cloud.reset();
    americanoCloud.save.mockReset();
    americanoCloud.saveV3.mockReset();
    americanoCloud.remove.mockReset();
    localStorage.clear();
    for (const record of await listLocalEventRecords()) {
      await removeLocalEventRecord(record.id);
    }
    useEventCatalogStore.setState({
      events: [],
      activeEventId: null,
      hydrated: false,
      lastError: null,
    });
    useEventStore.setState({ event: null, hydrated: true, lastError: null });
  });

  afterEach(() => {
    stopCloudSync();
    vi.useRealTimers();
  });

  it('displays a v3 operator broadcast without creating a competing cloud save', async () => {
    const event = createAmericanoEventV3('TV mirror');
    startCloudSync('user-1');
    await settle();
    expect(applyStorageBroadcast(event, event.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(useEventStore.getState().event?.name).toBe('TV mirror');
    expect(americanoCloud.saveV3).not.toHaveBeenCalled();
    expect(useCloudSyncStatus.getState().pendingEventIds).not.toContain(event.id);
  });

  it('does not replace a genuine pending v3 edit with a broadcast from another tab', async () => {
    const event = createAmericanoEventV3('Local unsaved');
    startCloudSync('user-1');
    await settle();
    useEventStore.setState({ event: event as unknown as EventState });
    expect(applyStorageBroadcast({ ...event, name: 'Other tab' }, event.id)).toBe(false);
    expect(useEventStore.getState().event?.name).toBe('Local unsaved');
  });

  it('pulls and stores the complete remote catalog without selecting one row', async () => {
    const alpha = eventFixture('event-alpha', 'Alpha');
    const bravo = eventFixture('event-bravo', 'Bravo');
    cloud.setEvents([remoteRow(alpha), remoteRow(bravo)]);

    startCloudSync('user-1');
    await settle();

    const records = await listLocalEventRecords();
    expect(records.map((record) => record.id).sort()).toEqual([
      alpha.id,
      bravo.id,
    ]);
    expect(useEventStore.getState().event).toBeNull();
  });

  it('settles only the selected event before an explicit owner action', async () => {
    const alpha = eventFixture('flush-alpha', 'Selected event');
    const bravo = eventFixture('flush-bravo', 'Unrelated event');
    await saveLocal(alpha);
    await saveLocal(bravo);
    startCloudSync('user-1');
    await settle();
    markLocalEventMutation(alpha, null);
    markLocalEventMutation(bravo, null);
    await flushCloudEvent(alpha.id);
    expect(cloud.upserts.map((row) => row.id)).toEqual([alpha.id]);
    expect(useCloudSyncStatus.getState().pendingEventIds).not.toContain(alpha.id);
    expect(useCloudSyncStatus.getState().pendingEventIds).toContain(bravo.id);
  });

  it('retains rapid v3 edits made during an in-flight save and uses the acknowledged revision next', async () => {
    const event = { ...createAmericanoEventV3('V3 rapid edits'), revision: '1' };
    await saveLocal(event as never);
    cloud.setEvents([remoteRow(event as never)]);
    await useEventStore.getState().selectEventById(event.id);
    startCloudSync('user-1');
    await settle();
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => { release = resolve; });
    americanoCloud.saveV3.mockImplementation(async (state, revision) => {
      if (revision === '1') await delayed;
      const next = { ...state, revision: String(Number(revision) + 1) };
      return { status: 'applied', snapshot: { event: { state: next } } };
    });
    useEventStore.getState().loadEvent({ ...event, name: 'First edit' });
    await vi.advanceTimersByTimeAsync(1100);
    expect(americanoCloud.saveV3).toHaveBeenCalledTimes(1);
    useEventStore.getState().loadEvent({ ...event, name: 'Second edit during save' });
    release();
    await settle();
    await flushCloudEvent(event.id);
    expect(americanoCloud.saveV3).toHaveBeenCalledTimes(2);
    expect(americanoCloud.saveV3.mock.calls[1][1]).toBe('2');
    expect(americanoCloud.saveV3.mock.calls[1][0].name).toBe('Second edit during save');
    expect(useEventStore.getState().event).toMatchObject({ name: 'Second edit during save', revision: '3' });
    expect(useCloudSyncStatus.getState().pendingEventIds).not.toContain(event.id);
  });

  it('does not delete the prior competition when the active selection changes', async () => {
    const alpha = eventFixture('event-alpha', 'Alpha');
    const bravo = eventFixture('event-bravo', 'Bravo');
    await saveLocal(alpha, Date.parse('2026-08-29T10:00:00.000Z'));
    await saveLocal(bravo, Date.parse('2026-08-29T10:00:00.000Z'));
    cloud.setEvents([remoteRow(alpha), remoteRow(bravo)]);
    await useEventStore.getState().selectEventById(alpha.id);

    startCloudSync('user-1');
    await settle();
    await useEventStore.getState().selectEventById(bravo.id);
    await vi.advanceTimersByTimeAsync(1_100);
    await settle();

    expect(cloud.rpcs).toEqual([]);
    expect(cloud.upserts).toEqual([]);
    expect((await listLocalEventRecords()).map((record) => record.id)).toEqual(
      expect.arrayContaining([alpha.id, bravo.id]),
    );
  });

  it('flushes every dirty competition rather than only the active one', async () => {
    const alpha = eventFixture('event-alpha', 'Alpha offline edit');
    const bravo = eventFixture('event-bravo', 'Bravo offline edit');
    await saveLocal(alpha);
    await saveLocal(bravo);
    startCloudSync('user-1');
    await settle();
    markLocalEventMutation(alpha, null);
    markLocalEventMutation(bravo, null);
    await flushCloudSync();
    await settle();

    expect(cloud.upserts.map((row) => row.id)).toEqual(
      expect.arrayContaining([alpha.id, bravo.id]),
    );
  });

  it('does not upload another account\'s device-local catalog during bootstrap', async () => {
    const alpha = eventFixture('event-alpha', 'Alpha private draft');
    await saveLocal(alpha);

    startCloudSync('user-a');
    await settle();
    useEventStore.setState({ event: alpha });
    stopCloudSync();

    startCloudSync('user-b');
    await settle();
    await vi.advanceTimersByTimeAsync(1_100);
    await flushCloudSync();
    await settle();

    expect(cloud.upserts).toEqual([]);
    expect(localStorage.getItem('koc-cloud-sync-v3:user-b')).not.toContain(alpha.id);
  });

  it('ignores legacy cancellation markers instead of deleting an event', async () => {
    localStorage.setItem('koc-cloud-sync-v2:user-1', JSON.stringify({
      tombstoneEventId: 'silver-koc',
    }));
    localStorage.setItem('koc-local-mutation-v2:user-1', JSON.stringify({
      cancelledEventId: 'silver-koc',
    }));

    startCloudSync('user-1');
    await settle();
    await vi.advanceTimersByTimeAsync(1_100);

    expect(cloud.rpcs).toEqual([]);
    expect(localStorage.getItem('koc-cloud-sync-v2:user-1')).toBeNull();
    expect(localStorage.getItem('koc-local-mutation-v2:user-1')).toBeNull();
  });

  it('deletes through the exact-id RPC and never issues an account-wide delete', async () => {
    const alpha = eventFixture('event-alpha', 'Alpha');
    const bravo = eventFixture('event-bravo', 'Bravo');
    cloud.setEvents([remoteRow(alpha), remoteRow(bravo)]);
    startCloudSync('user-1');
    await settle();

    await deleteCloudEvent(alpha.id);
    await settle();

    expect(cloud.rpcs).toEqual([alpha.id]);
    expect((await listLocalEventRecords()).find((record) => record.id === bravo.id)).toBeTruthy();
    expect(localStorage.getItem('koc-cloud-sync-v3:user-1')).toContain(alpha.id);
  });

  it('applies realtime updates only to their matching catalog record', async () => {
    const alpha = eventFixture('event-alpha', 'Alpha');
    const bravo = eventFixture('event-bravo', 'Bravo');
    await saveLocal(alpha, Date.parse('2026-08-29T10:00:00.000Z'));
    await saveLocal(bravo, Date.parse('2026-08-29T10:00:00.000Z'));
    cloud.setEvents([remoteRow(alpha), remoteRow(bravo)]);
    useEventCatalogStore.setState({ activeEventId: alpha.id });
    useEventStore.setState({ event: alpha });
    startCloudSync('user-1');
    await settle();

    const updatedBravo = { ...bravo, name: 'Bravo remotely edited' };
    cloud.emit('events', {
      eventType: 'UPDATE',
      old: {},
      new: remoteRow(updatedBravo, '2026-08-29T11:00:00.000Z'),
    });
    await settle();

    expect(useEventStore.getState().event?.id).toBe(alpha.id);
    expect(
      (await listLocalEventRecords()).find((record) => record.id === bravo.id)?.state.name,
    ).toBe('Bravo remotely edited');
  });

  it('removes only the tombstoned event and keeps the active event intact', async () => {
    const alpha = eventFixture('event-alpha', 'Alpha');
    const bravo = eventFixture('event-bravo', 'Bravo');
    await saveLocal(alpha);
    await saveLocal(bravo);
    cloud.setEvents([remoteRow(alpha), remoteRow(bravo)]);
    useEventCatalogStore.setState({ activeEventId: alpha.id });
    useEventStore.setState({ event: alpha });
    startCloudSync('user-1');
    await settle();

    cloud.emit('event_tombstones', {
      eventType: 'INSERT',
      old: {},
      new: {
        event_id: bravo.id,
        deleted_at: '2026-08-29T11:00:00.000Z',
      },
    });
    await settle();

    expect(useEventStore.getState().event?.id).toBe(alpha.id);
    expect((await listLocalEventRecords()).find((record) => record.id === bravo.id)).toBeUndefined();
    expect((await listLocalEventRecords()).find((record) => record.id === alpha.id)).toBeTruthy();
  });

  it('does not turn legacy cancellation markers into exact-id deletions', async () => {
    const preserved = eventFixture('legacy-preserved-event', 'Preserved event');
    await saveLocal(preserved);
    localStorage.setItem('koc-cloud-sync-v2:user-1', JSON.stringify({
      lastSyncedEventId: preserved.id,
      tombstoneEventId: preserved.id,
    }));
    localStorage.setItem('koc-local-mutation-v2:user-1', JSON.stringify({
      cancelledEventId: preserved.id,
    }));

    startCloudSync('user-1');
    await settle();
    await vi.advanceTimersByTimeAsync(1_100);
    await settle();

    expect(cloud.rpcs).toEqual([]);
    expect((await listLocalEventRecords()).find((record) => record.id === preserved.id))
      .toBeTruthy();
    expect(localStorage.getItem('koc-cloud-sync-v2:user-1')).toBeNull();
    expect(localStorage.getItem('koc-local-mutation-v2:user-1')).toBeNull();
  });

  it('does not upload another account\'s local catalog during bootstrap', async () => {
    const accountA = eventFixture('account-a-local-event', 'Account A local event');
    const accountB = eventFixture('account-b-remote-event', 'Account B remote event');
    await saveLocal(accountA);
    localStorage.setItem('koc-local-mutation-v3:account-a', JSON.stringify({
      dirtyById: {
        [accountA.id]: { fingerprint: JSON.stringify(accountA), changedAt: Date.now() },
      },
      tombstonesById: {},
    }));
    cloud.setEvents([remoteRow(accountB)]);

    startCloudSync('account-b');
    await settle();
    await vi.advanceTimersByTimeAsync(1_100);
    await settle();

    expect(cloud.upserts.some((row) => row.id === accountA.id)).toBe(false);
    expect((await listLocalEventRecords()).map((record) => record.id)).toEqual(
      expect.arrayContaining([accountA.id, accountB.id]),
    );
  });

  it('does not cloud-upsert an event merely because it was selected', async () => {
    const alpha = eventFixture('pure-selection-alpha', 'Alpha');
    const bravo = eventFixture('pure-selection-bravo', 'Bravo');
    const remoteAt = Date.parse('2026-08-29T10:00:00.000Z');
    await saveLocal(alpha, remoteAt);
    await saveLocal(bravo, remoteAt);
    cloud.setEvents([remoteRow(alpha), remoteRow(bravo)]);
    useEventCatalogStore.setState({ activeEventId: alpha.id });
    useEventStore.setState({ event: alpha });

    startCloudSync('user-1');
    await settle();
    await useEventStore.getState().selectEventById(bravo.id);
    await vi.advanceTimersByTimeAsync(1_100);
    await settle();

    expect(useEventStore.getState().event?.id).toBe(bravo.id);
    expect(cloud.upserts.some((row) => row.id === bravo.id)).toBe(false);
    expect(cloud.rpcs).toEqual([]);
  });

  it('keeps an unversioned edit made while the initial pull is pending for explicit recovery', async () => {
    const alpha = eventFixture('pending-pull-alpha', 'Before edit');
    const remoteAt = Date.parse('2026-08-29T10:00:00.000Z');
    await saveLocal(alpha, remoteAt);
    await useEventStore.getState().selectEventById(alpha.id);

    let resolvePull: (result: { data: unknown[]; error: null }) => void = () => undefined;
    cloud.setEventQueryImpl(() => new Promise((resolve) => {
      resolvePull = resolve;
    }));

    startCloudSync('user-1');
    await settle();
    const edited = { ...alpha, name: 'Edited while connecting' };
    useEventStore.setState({ event: edited });
    await settle();

    resolvePull({ data: [remoteRow(alpha)], error: null });
    await settle();
    await vi.advanceTimersByTimeAsync(1_100);
    await settle();

    expect(cloud.upserts).toHaveLength(0);
    expect(useEventStore.getState().event?.name).toBe(edited.name);
    expect(useCloudSyncStatus.getState().conflicts).toEqual([expect.objectContaining({eventId:alpha.id})]);
  });

  it('does not let a stopped delete session erase a newer event dirty marker', async () => {
    const alpha = eventFixture('late-delete-alpha', 'Delete me');
    const bravo = eventFixture('late-delete-bravo', 'Keep my pending edit');
    cloud.setEvents([remoteRow(alpha)]);
    startCloudSync('user-1');
    await settle();

    let resolveDelete: (result: { data: unknown; error: null }) => void = () => undefined;
    cloud.setRpcImpl(() => new Promise((resolve) => {
      resolveDelete = resolve;
    }));
    const deleting = deleteCloudEvent(alpha.id);
    await settle();
    expect(cloud.rpcs).toEqual([alpha.id]);
    stopCloudSync();

    cloud.setEvents([]);
    await saveLocal(bravo);
    startCloudSync('user-1');
    await settle();
    useEventStore.setState({ event: bravo });
    await settle();
    stopCloudSync();
    expect(localStorage.getItem('koc-cloud-sync-v3:user-1')).toContain(bravo.id);

    resolveDelete({ data: '2026-08-29T12:00:00.000Z', error: null });
    await deleting;
    await settle();
    expect(localStorage.getItem('koc-cloud-sync-v3:user-1')).toContain(bravo.id);

    startCloudSync('user-1');
    await settle();
    await vi.advanceTimersByTimeAsync(1_100);
    await settle();

    expect(cloud.upserts.some((row) => row.id === bravo.id)).toBe(true);
  });

  it('retries pending exact deletes and dirty saves even when the initial pull fails', async () => {
    const alpha = eventFixture('offline-delete-alpha', 'Delete offline');
    const bravo = eventFixture('offline-save-bravo', 'Save offline');
    await saveLocal(bravo);
    localStorage.setItem('koc-cloud-sync-v3:user-1', JSON.stringify({
      dirtyById: {
        [bravo.id]: { fingerprint: JSON.stringify(bravo), changedAt: Date.now() },
      },
      tombstonesById: {
        [alpha.id]: { deletedAt: Date.now(), pending: true },
      },
      remoteUpdatedAtById: {},
    }));
    cloud.setEventsError('network unavailable');

    startCloudSync('user-1');
    await settle();
    await vi.advanceTimersByTimeAsync(1_100);
    await settle();

    expect(cloud.rpcs).toContain(alpha.id);
    expect(cloud.upserts.some((row) => row.id === bravo.id)).toBe(true);
  });

  it('bounds a flush even while the initial cloud pull never resolves', async () => {
    cloud.setEventQueryImpl(() => new Promise(() => undefined));
    startCloudSync('user-1');
    await settle();

    const flush = flushCloudSync();
    await vi.advanceTimersByTimeAsync(4_100);
    await expect(flush).resolves.toMatchObject({ ok: false });
  });

  it('applies a clean active remote state without echoing it as a local upsert', async () => {
    const alpha = eventFixture('clean-active-alpha', 'Old local name');
    const updated = { ...alpha, name: 'Cloud name' };
    const localAt = Date.parse('2026-08-29T10:00:00.000Z');
    await saveLocal(alpha, localAt);
    await useEventStore.getState().selectEventById(alpha.id);
    cloud.setEvents([remoteRow(updated, '2026-08-29T11:00:00.000Z')]);

    startCloudSync('user-1');
    await settle();
    await vi.advanceTimersByTimeAsync(1_100);
    await settle();

    expect(useEventStore.getState().event?.name).toBe(updated.name);
    expect(cloud.upserts).toEqual([]);
  });

  it('does not resurrect an event when a tombstone arrives before the initial pull', async () => {
    const alpha = eventFixture('tombstone-first-alpha', 'Stale cloud event');
    await saveLocal(alpha);
    let resolvePull: (result: { data: unknown[]; error: null }) => void = () => undefined;
    cloud.setEventQueryImpl(() => new Promise((resolve) => {
      resolvePull = resolve;
    }));

    startCloudSync('user-1');
    await settle();
    cloud.emit('event_tombstones', {
      eventType: 'INSERT',
      old: {},
      new: {
        event_id: alpha.id,
        deleted_at: '2026-08-29T11:00:00.000Z',
      },
    });
    await settle();
    resolvePull({ data: [remoteRow(alpha)], error: null });
    await settle();
    await vi.advanceTimersByTimeAsync(1_100);

    expect((await listLocalEventRecords()).some((record) => record.id === alpha.id)).toBe(false);
    expect(cloud.upserts).toEqual([]);
  });

  it('rejects realtime state while a local edit is waiting to save', async () => {
    const alpha = eventFixture('dirty-realtime-alpha', 'Original');
    const remoteAt = Date.parse('2026-08-29T10:00:00.000Z');
    await saveLocal(alpha, remoteAt);
    cloud.setEvents([remoteRow(alpha)]);
    await useEventStore.getState().selectEventById(alpha.id);
    startCloudSync('user-1');
    await settle();

    const edited = { ...alpha, name: 'Local court edit' };
    useEventStore.setState({ event: edited });
    cloud.emit('events', {
      eventType: 'UPDATE',
      old: {},
      new: remoteRow({ ...alpha, name: 'Stale remote echo' }, '2026-08-29T11:00:00.000Z'),
    });
    await settle();

    expect(useEventStore.getState().event?.name).toBe(edited.name);
    await vi.advanceTimersByTimeAsync(1_100);
    await settle();
    expect((cloud.upserts.at(-1)?.state as EventState).name).toBe(edited.name);
  });

  it('serializes snapshots of the same id so an older write cannot finish last', async () => {
    const alpha = eventFixture('event-alpha', 'Alpha');
    await saveLocal(alpha);
    cloud.setEvents([remoteRow(alpha)]);
    useEventCatalogStore.setState({ activeEventId: alpha.id });
    useEventStore.setState({ event: alpha });
    startCloudSync('user-1');
    await settle();

    const resolvers: Array<() => void> = [];
    cloud.setUpsertImpl(() => new Promise((resolve) => {
      resolvers.push(() => resolve({ error: null }));
    }));

    const first = { ...alpha, name: 'First edit' };
    useEventStore.setState({ event: first });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(cloud.upserts).toHaveLength(1);

    const second = { ...alpha, name: 'Second edit' };
    useEventStore.setState({ event: second });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(cloud.upserts).toHaveLength(1);

    resolvers[0]();
    await settle();
    expect(cloud.upserts).toHaveLength(2);
    expect((cloud.upserts[1].state as EventState).name).toBe('Second edit');
    resolvers[1]();
    await settle();
  });

  it('keeps a stale Americano draft locally when the server returns a revision conflict', async () => {
    const event = { ...americanoV2Fixture(), id: 'versioned-conflict', revision: '4', name: 'Local draft' };
    await saveLocal(event as unknown as EventState);
    useEventStore.setState({ event: event as never });
    americanoCloud.save.mockResolvedValue({
      status: 'conflict', requestId: 'server-request', code: 'EVENT_REVISION_CONFLICT',
      snapshot: { event: { id: event.id, protocolVersion: 2, revision: '5', updatedAt: new Date().toISOString(), state: { ...event, revision: '5', name: 'Remote draft' } }, signup: null },
    });

    startCloudSync('user-1');
    await settle();
    markLocalEventMutation(event, null);
    const result = await flushCloudSync();
    await settle();

    expect(result.ok).toBe(false);
    expect(useCloudSyncStatus.getState().error).toMatch(/another device/i);
    expect((await listLocalEventRecords()).find((row) => row.id === event.id)?.state.name).toBe('Local draft');
    expect(localStorage.getItem('koc-cloud-sync-v3:user-1')).toContain(event.id);
  });

  it('does not discard a newer Americano edit when an earlier save is acknowledged', async () => {
    const original = { ...americanoV2Fixture(), id: 'versioned-in-flight', revision: '3', name: 'First local edit' };
    await saveLocal(original as unknown as EventState);
    useEventStore.setState({ event: original as never });
    let resolveSave: (value: unknown) => void = () => undefined;
    americanoCloud.save.mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve; }));
    americanoCloud.save.mockImplementationOnce(async (next: typeof original) => ({
      status: 'applied', requestId: 'second-save', committedEventRevision: '5',
      snapshot: { event: { id: next.id, protocolVersion: 2, revision: '5', updatedAt: new Date().toISOString(), state: { ...next, revision: '5' } }, signup: null },
    }));

    startCloudSync('user-1');
    await settle();
    markLocalEventMutation(original, null);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(americanoCloud.save).toHaveBeenCalledTimes(1);

    const newer = { ...original, name: 'Second local edit' };
    useEventStore.setState({ event: newer as never });
    markLocalEventMutation(newer, null);
    resolveSave({
      status: 'applied', requestId: 'first-save', committedEventRevision: '4',
      snapshot: { event: { id: original.id, protocolVersion: 2, revision: '4', updatedAt: new Date().toISOString(), state: { ...original, revision: '4' } }, signup: null },
    });
    await settle();
    await vi.advanceTimersByTimeAsync(1_100);
    await settle();

    expect(americanoCloud.save).toHaveBeenCalledTimes(2);
    expect(americanoCloud.save.mock.calls[1][0].name).toBe('Second local edit');
    expect(useEventStore.getState().event?.name).toBe('Second local edit');
  });

  it('deletes protocol-2 Americano events through the versioned tombstone RPC', async () => {
    const event = { ...americanoV2Fixture(), id: 'versioned-delete', revision: '9' };
    await saveLocal(event as unknown as EventState);
    useEventStore.setState({ event: event as never });
    americanoCloud.remove.mockResolvedValue({
      status: 'applied', requestId: 'delete-request', eventId: event.id, deletedAt: new Date().toISOString(),
    });
    startCloudSync('user-1');
    await settle();

    await deleteCloudEvent(event.id);
    await settle();

    expect(americanoCloud.remove).toHaveBeenCalledWith(expect.objectContaining({ eventId: event.id, baseEventRevision: '9' }));
    expect(cloud.rpcs).toEqual([]);
    expect(localStorage.getItem('koc-cloud-sync-v3:user-1')).toContain('"pending":false');
    // Local removal is deliberately owned by eventStore.deleteLocalEvent so a
    // failed remote request cannot erase the only recoverable draft.
    expect((await listLocalEventRecords()).find((row) => row.id === event.id)).toBeTruthy();
  });

  it('rejects a concurrent device revision and archives the draft before loading cloud', async () => {
    const alpha = eventFixture('concurrent-legacy', 'Original');
    alpha.settings.publishedSignupId = 'published-original';
    await saveLocal(alpha); cloud.setEvents([remoteRow(alpha)]);
    await useEventStore.getState().selectEventById(alpha.id);
    startCloudSync('user-1'); await settle();
    useEventStore.getState().setEventName('Local scorekeeper edit');
    const otherDevice = {...alpha,venue:'Other device change'};
    cloud.emit('events',{eventType:'UPDATE',new:remoteRow(otherDevice,'2026-08-29T11:00:00Z','2')});
    await vi.advanceTimersByTimeAsync(1100); await settle();
    expect(cloud.upserts).toHaveLength(0);
    expect(useCloudSyncStatus.getState().conflicts[0]).toMatchObject({eventId:alpha.id});
    expect(getCloudSyncDraft(alpha.id)?.name).toBe('Local scorekeeper edit');
    const recoveryId=await resolveCloudSyncConflict(alpha.id);
    const recovery=(await listLocalEventRecords()).find(record=>record.id===recoveryId)!;
    expect(recovery.archivedAt).not.toBe(null);
    expect(recovery.state.name).toBe('Local scorekeeper edit (local recovery)');
    expect(recovery.state.settings.publishedSignupId).toBeUndefined();
    expect(useEventStore.getState().event).toMatchObject({name:'Original',venue:'Other device change'});
    expect(useCloudSyncStatus.getState().conflicts).toEqual([]);
    expect((await flushCloudSync()).ok).toBe(true);
  });

  it('automatically retries a transient failed save without another local edit', async () => {
    const alpha=eventFixture('automatic-retry','Retry');
    await saveLocal(alpha); cloud.setEvents([remoteRow(alpha)]);
    await useEventStore.getState().selectEventById(alpha.id);
    startCloudSync('user-1'); await settle();
    cloud.setUpsertImpl(async()=>({error:{message:'offline'}}));
    useEventStore.getState().setEventName('Saved after reconnect');
    await vi.advanceTimersByTimeAsync(1100); await settle();
    expect(useCloudSyncStatus.getState().phase).toBe('error');
    cloud.setUpsertImpl(async()=>({error:null}));
    await vi.advanceTimersByTimeAsync(3500); await settle();
    expect(cloud.upserts).toHaveLength(2);
    expect(useCloudSyncStatus.getState().pendingEventIds).toEqual([]);
    expect(useCloudSyncStatus.getState().phase).toBe('synced');
  });

  it('replays the same save receipt after an acknowledgement is lost', async () => {
    const alpha=eventFixture('ambiguous-save','Receipt replay');
    await saveLocal(alpha); cloud.setEvents([remoteRow(alpha)]);
    await useEventStore.getState().selectEventById(alpha.id);
    startCloudSync('user-1'); await settle();
    cloud.loseNextAcknowledgement();
    useEventStore.getState().setEventName('Accepted once');
    await vi.advanceTimersByTimeAsync(1100); await settle();
    expect(useCloudSyncStatus.getState().phase).toBe('error');
    await retryCloudSync(); await settle();
    expect(cloud.saveRequests).toHaveLength(2);
    expect(cloud.saveRequests[1]).toEqual(cloud.saveRequests[0]);
    expect(cloud.upserts).toHaveLength(1);
    expect(useCloudSyncStatus.getState().pendingEventIds).toEqual([]);
  });

  it('rebases edits after an ambiguous save onto its acknowledged revision', async () => {
    const alpha=eventFixture('ambiguous-newer-edit','Newer edit');
    await saveLocal(alpha); cloud.setEvents([remoteRow(alpha)]);
    await useEventStore.getState().selectEventById(alpha.id);
    startCloudSync('user-1'); await settle();
    cloud.loseNextAcknowledgement();
    useEventStore.getState().setEventName('First accepted edit');
    await vi.advanceTimersByTimeAsync(1100); await settle();
    useEventStore.getState().setEventName('Second local edit');
    await retryCloudSync();
    await vi.advanceTimersByTimeAsync(1100); await settle();
    expect(cloud.saveRequests[1]).toEqual(cloud.saveRequests[0]);
    expect(cloud.saveRequests.at(-1)?.p_base_revision).toBe('2');
    expect(cloud.upserts.at(-1)?.state).toMatchObject({name:'Second local edit'});
    expect(useCloudSyncStatus.getState().pendingEventIds).toEqual([]);
  });

  it('accepts a later cloud revision despite an older wall-clock time', async () => {
    const alpha=eventFixture('clock-safe','Before');
    await saveLocal(alpha,Date.now()+86400000); cloud.setEvents([remoteRow(alpha)]);
    await useEventStore.getState().selectEventById(alpha.id);
    startCloudSync('user-1'); await settle();
    cloud.emit('events',{eventType:'UPDATE',new:remoteRow({...alpha,name:'Revision wins'},'2020-01-01T00:00:00Z','2')});
    await settle();
    expect(useEventStore.getState().event?.name).toBe('Revision wins');
    expect(cloud.upserts).toEqual([]);
  });

  it('archives a dirty event deleted elsewhere and never recreates its UUID', async () => {
    const alpha=eventFixture('deleted-dirty','Deleted during edit');
    await saveLocal(alpha); cloud.setEvents([remoteRow(alpha)]);
    await useEventStore.getState().selectEventById(alpha.id);
    startCloudSync('user-1'); await settle();
    useEventStore.getState().setEventName('Unsaved local result');
    cloud.emit('event_tombstones',{eventType:'INSERT',new:{event_id:alpha.id,deleted_at:new Date().toISOString()}});
    await settle(100);
    const records=await listLocalEventRecords();
    expect(records.some(record=>record.id===alpha.id)).toBe(false);
    expect(records.some(record=>record.state.name==='Unsaved local result (local recovery)' && record.archivedAt!==null)).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(cloud.upserts).toEqual([]);
    expect(useCloudSyncStatus.getState().conflicts[0]?.deleted).toBe(true);
  });

  it('reconciles clean displays after a reconnect', async () => {
    const alpha=eventFixture('display-reconnect','Old display');
    await saveLocal(alpha); cloud.setEvents([remoteRow(alpha)]);
    await useEventStore.getState().selectEventById(alpha.id);
    startCloudSync('user-1'); await settle();
    cloud.setEvents([remoteRow({...alpha,name:'Missed while offline'},'2020-01-01T00:00:00Z','2')]);
    window.dispatchEvent(new Event('online'));
    await settle(100);
    expect(useEventStore.getState().event?.name).toBe('Missed while offline');
    expect(cloud.upserts).toEqual([]);
  });

  it('does not retry a conflict when reconnect or Retry sync is requested', async () => {
    const alpha=eventFixture('conflict-paused','Original');
    await saveLocal(alpha); cloud.setEvents([remoteRow(alpha)]);
    await useEventStore.getState().selectEventById(alpha.id);
    startCloudSync('user-1'); await settle();
    useEventStore.getState().setEventName('Local draft');
    cloud.emit('events',{eventType:'UPDATE',new:remoteRow({...alpha,name:'Other device'},undefined,'2')});
    await vi.advanceTimersByTimeAsync(1100); await settle();
    const attempts=cloud.saveRequests.length;
    await retryCloudSync();
    await vi.advanceTimersByTimeAsync(60000);
    expect(cloud.saveRequests).toHaveLength(attempts);
    expect(getCloudSyncDraft(alpha.id)?.name).toBe('Local draft');
  });

  it('does not advance an independent local draft to another tab\'s shared base revision', async () => {
    const alpha=eventFixture('independent-tabs','Original');
    await saveLocal(alpha); cloud.setEvents([remoteRow(alpha)]);
    await useEventStore.getState().selectEventById(alpha.id);
    startCloudSync('user-1'); await settle();
    useEventStore.getState().setEventName('This tab local draft');
    const other={...alpha,name:'Different tab accepted edit'};
    cloud.emit('events',{eventType:'UPDATE',new:remoteRow(other,undefined,'2')});
    // Another tab writes its own mutation ledger into the same localStorage.
    localStorage.setItem('koc-local-mutation-v3:user-1',JSON.stringify({dirtyById:{[alpha.id]:{
      fingerprint:JSON.stringify({...other,venue:'Other tab follow-up'}),baseRevision:'2',changedAt:Date.now(),lineageId:'other-tab-lineage',
    }},tombstonesById:{}}));
    const result=await flushCloudSync();
    expect(result.ok).toBe(false);
    expect(cloud.saveRequests.at(-1)?.p_base_revision).toBe('1');
    expect(cloud.upserts).toEqual([]);
    expect(getCloudSyncDraft(alpha.id)?.name).toBe('This tab local draft');
  });

  it('replays an unsettled receipt after a sync session restart',async()=>{
    const alpha=eventFixture('receipt-restart','Original');
    await saveLocal(alpha); cloud.setEvents([remoteRow(alpha)]);
    await useEventStore.getState().selectEventById(alpha.id);
    startCloudSync('user-1'); await settle();
    cloud.loseNextAcknowledgement();
    useEventStore.getState().setEventName('Accepted before restart');
    await vi.advanceTimersByTimeAsync(1100); await settle();
    stopCloudSync(); startCloudSync('user-1'); await settle();
    await flushCloudSync(); await settle();
    expect(cloud.saveRequests[1]).toEqual(cloud.saveRequests[0]);
    expect(cloud.upserts).toHaveLength(1);
    expect(useCloudSyncStatus.getState().pendingEventIds).toEqual([]);
  });
});
