import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/hooks/useAuth';

const fixture = vi.hoisted(() => ({
  getSession: vi.fn(), rpc: vi.fn(), signOut: vi.fn(),
  stop: vi.fn(), start: vi.fn(), flush: vi.fn(),
  authListener: null as null | ((event:string,session:{user:{id:string};access_token:string}|null)=>void),
  tournament: { pendingOperations: [] as unknown[], records: [] as unknown[], active: null },
}));
vi.mock('@/lib/supabase', () => ({supabase:{
  rpc: fixture.rpc,
  auth:{getSession:fixture.getSession,signOut:fixture.signOut,onAuthStateChange:(listener:typeof fixture.authListener)=>{fixture.authListener=listener;return {data:{subscription:{unsubscribe:vi.fn()}}};}},
}}));
vi.mock('@/store/cloudSync', () => ({stopCloudSync:fixture.stop,startCloudSync:fixture.start,flushCloudSync:fixture.flush}));
vi.mock('@/store/tournamentStore', () => ({useTournamentStore:{getState:()=>fixture.tournament}}));

const session=(id='owner-a')=>({data:{session:{user:{id},access_token:'synthetic-test-session'}}});

describe('account deletion synchronization boundary', () => {
  beforeEach(()=>{
    vi.clearAllMocks(); fixture.getSession.mockResolvedValue(session());
    fixture.rpc.mockResolvedValue({error:null}); fixture.signOut.mockResolvedValue({error:null});
    fixture.flush.mockResolvedValue({ok:true,pendingEventIds:[]});
    fixture.tournament.pendingOperations=[]; fixture.tournament.records=[]; fixture.tournament.active=null;
  });

  it('checks protected Tournament work before stopping any cloud sync', async () => {
    fixture.tournament.pendingOperations=[{operationId:'pending-create'}];
    const {result}=renderHook(()=>useAuth());
    await waitFor(()=>expect(result.current.user?.id).toBe('owner-a'));
    let deletion!: {error?:string};
    await act(async()=>{deletion=await result.current.deleteAccount()});
    expect(deletion.error).toMatch(/Tournament/);
    expect(fixture.stop).not.toHaveBeenCalled();
    expect(fixture.rpc).not.toHaveBeenCalled();
  });

  it('restarts the same owner after a rejected deletion RPC', async () => {
    fixture.rpc.mockResolvedValue({error:{message:'Delete temporarily unavailable'}});
    const {result}=renderHook(()=>useAuth());
    await waitFor(()=>expect(result.current.user?.id).toBe('owner-a'));
    await act(async()=>{expect(await result.current.deleteAccount()).toEqual({error:'Delete temporarily unavailable'})});
    expect(fixture.stop).toHaveBeenCalledTimes(1);
    expect(fixture.start).toHaveBeenCalledWith('owner-a');
    expect(fixture.signOut).not.toHaveBeenCalled();
  });

  it('restarts sync when the deletion transport throws', async () => {
    fixture.rpc.mockRejectedValue(new Error('offline'));
    const {result}=renderHook(()=>useAuth());
    await waitFor(()=>expect(result.current.user?.id).toBe('owner-a'));
    await act(async()=>{expect(await result.current.deleteAccount()).toEqual({error:'offline'})});
    expect(fixture.start).toHaveBeenCalledWith('owner-a');
  });

  it('keeps synchronization stopped after successful deletion', async () => {
    const {result}=renderHook(()=>useAuth());
    await waitFor(()=>expect(result.current.user?.id).toBe('owner-a'));
    await act(async()=>{expect(await result.current.deleteAccount()).toEqual({})});
    expect(fixture.stop).toHaveBeenCalledTimes(1);
    expect(fixture.start).not.toHaveBeenCalled();
    expect(fixture.signOut).toHaveBeenCalledTimes(1);
  });

  it('never restarts the old owner after the session changes during deletion', async () => {
    fixture.rpc.mockImplementation(async()=>{
      fixture.getSession.mockResolvedValue(session('owner-b'));
      fixture.authListener?.('SIGNED_IN',session('owner-b').data.session);
      return {error:{message:'Failed'}};
    });
    const {result}=renderHook(()=>useAuth());
    await waitFor(()=>expect(result.current.user?.id).toBe('owner-a'));
    await act(async()=>{await result.current.deleteAccount()});
    expect(fixture.start).not.toHaveBeenCalled();
  });

  it('blocks sign-out when the safe flush reports pending changes', async () => {
    fixture.flush.mockResolvedValue({ok:false,pendingEventIds:['event-a'],error:'Review this event conflict'});
    const {result}=renderHook(()=>useAuth());
    await waitFor(()=>expect(result.current.user?.id).toBe('owner-a'));
    await act(async()=>{expect((await result.current.signOut()).error).toMatch(/conflict/)});
    expect(fixture.signOut).not.toHaveBeenCalled();
  });

  it('keeps a newer auth event when the initial session read completes late',async()=>{
    let finish!: (value:ReturnType<typeof session>)=>void;
    fixture.getSession.mockReturnValue(new Promise(resolve=>{finish=resolve}));
    const {result}=renderHook(()=>useAuth());
    act(()=>fixture.authListener?.('SIGNED_IN',session('owner-b').data.session));
    await waitFor(()=>expect(result.current.user?.id).toBe('owner-b'));
    await act(async()=>{finish(session('owner-a'))});
    expect(result.current.user?.id).toBe('owner-b');
    expect(result.current.loading).toBe(false);
  });
});
