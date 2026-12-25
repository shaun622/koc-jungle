import { useEffect, useRef, useState } from 'react';
// eslint-disable-next-line import/no-unresolved
import { useRegisterSW } from 'virtual:pwa-register/react';
import { flushCloudSync } from '@/store/cloudSync';
import { useTournamentStore } from '@/store/tournamentStore';

import { getUpdateGuard, useUpdateReason } from '@/hooks/useUpdateGuard';
import { hasUnsavedLocalEvents, useEventStore } from '@/store/eventStore';

function liveReason(eventStatus?: string) {
  return eventStatus === 'round-in-progress' || eventStatus === 'qualifier' || eventStatus === 'between-rounds'
    ? 'Finish scoring before refreshing.'
    : null;
}

function tournamentReason() {
  const { active, pendingOperations } = useTournamentStore.getState();
  return pendingOperations.length || (active && (active.projected.lifecycle === 'live' || active.outbox.length))
    ? 'Finish and sync this tournament before refreshing.'
    : null;
}

function blockedReason() {
  return getUpdateGuard() || liveReason(useEventStore.getState().event?.status) || tournamentReason()
    || (hasUnsavedLocalEvents() ? 'A local save failed. Save your changes before refreshing.' : null);
}

/**
 * Listens for a fresh service-worker version and prompts the operator to
 * refresh. Sits as a small floating toast at the bottom-right.
 */
export function UpdatePrompt() {
  const draft = useUpdateReason();
  const live = useEventStore(state => liveReason(state.event?.status));
  const complete = useEventStore(state => state.event?.status === 'complete');
  const tournament = useTournamentStore(tournamentReason);
  const [error, setError] = useState<string | null>(null);
  const reason = draft || live || tournament;
  const ready = useRef<(() => void) | null>(null);
  const {
    needRefresh: [needRefresh, setNeedRefresh],
    offlineReady: [offlineReady, setOfflineReady],
    updateServiceWorker,
  } = useRegisterSW({
    // Another tab may activate the worker. Only this tab's own successful
    // flush grants permission to reload its document.
    onNeedReload() { ready.current?.(); },
    onRegisteredSW(swUrl) {
      // eslint-disable-next-line no-console
      console.log('[pwa] service worker registered:', swUrl);
    },
    onRegisterError(err) {
      // eslint-disable-next-line no-console
      console.warn('[pwa] service worker registration error', err);
    },
  });

  // Auto-dismiss the offline-ready toast after a short delay
  const [autoHide, setAutoHide] = useState(false);
  const [updating, setUpdating] = useState(false);
  useEffect(() => {
    if (!offlineReady) return;
    const id = setTimeout(() => setAutoHide(true), 5000);
    return () => clearTimeout(id);
  }, [offlineReady]);

  useEffect(() => () => { ready.current = null; }, []);

  async function applyUpdate() {
    if (updating) return;
    const blocked = blockedReason();
    if (blocked) { setError(blocked); return; }
    setUpdating(true);
    setError(null);
    const original = useEventStore.getState().event;
    const stop = (message: string) => {
      ready.current = null;
      setUpdating(false);
      setError(message);
    };
    const changed = () => blockedReason() || (original !== useEventStore.getState().event
      ? 'Your event changed. Check the latest scores and refresh again.' : null);
    try {
      const result = await flushCloudSync();
      if (!result.ok) return stop('Sync is incomplete. Resolve pending saves and try again.');
      const guard = changed();
      if (guard) return stop(guard);
      ready.current = () => {
        const reason = changed();
        if (reason) return stop(reason);
        ready.current = null;
        window.location.reload();
      };
      await updateServiceWorker();
      // A worker already activated by another tab may not emit controlling.
      const reload = ready.current;
      if (reload) window.setTimeout(() => {
        if (ready.current === reload) reload();
      }, 8000);
    } catch {
      stop('The update could not finish. Your current session is still open.');
    }
  }

  if (needRefresh) {
    return (
      <div className="pwa-toast pwa-toast--update" role="status">
        <div className="pwa-toast-body">
          <strong>New version available.</strong>
          <span>{reason || error || 'Refresh when you’ve finished editing.'}</span>
        </div>
        <button
          className="btn primary sm"
          disabled={updating || !!reason}
          onClick={applyUpdate}
        >
          {updating ? 'Updating…' : 'Refresh'}
        </button>
        <button
          className="btn ghost sm"
          disabled={updating}
          onClick={() => setNeedRefresh(false)}
        >
          Later
        </button>
      </div>
    );
  }

  if (offlineReady && !autoHide && !complete && !live) {
    return (
      <div className="pwa-toast pwa-toast--offline" role="status">
        <div className="pwa-toast-body">
          <strong>Offline-ready.</strong>
          <span>The app will keep running even without WiFi.</span>
        </div>
        <button className="btn ghost sm" onClick={() => setOfflineReady(false)}>
          Dismiss
        </button>
      </div>
    );
  }

  return null;
}
