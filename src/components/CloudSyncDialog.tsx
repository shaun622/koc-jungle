import { useLayoutEffect, useRef, useState } from 'react';
import { getCloudSyncDraft, resolveCloudSyncConflict, retryCloudSync, useCloudSyncStatus } from '@/store/cloudSync';
import { downloadJsonFile, toExportJson } from '@/utils/exportImport';
import { Portal } from './Portal';

export function CloudSyncDialog({ onClose, returnFocus }: { onClose: () => void; returnFocus?: HTMLElement | null }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node) return;
    const trigger = returnFocus ?? document.activeElement;
    if (node.showModal) node.showModal();
    else node.setAttribute('open', '');
    // Start at the explanation even when several conflicts make the list scroll.
    title.current?.focus();
    return () => {
      node.close?.();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [returnFocus]);
  const status = useCloudSyncStatus();
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState('');

  async function recover(eventId: string) {
    const deleted = status.conflicts.find((conflict) => conflict.eventId === eventId)?.deleted;
    setBusy(eventId);
    setMessage('');
    try {
      await resolveCloudSyncConflict(eventId);
      setMessage(deleted
        ? 'Your local draft is saved as a separate recovery copy in Archived events. The deleted event is closed.'
        : 'Your local draft is saved as a separate recovery copy in Archived events. The latest cloud event is now loaded.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not finish recovery. Your local draft is kept.');
    } finally { setBusy(null); }
  }

  return (
    <Portal>
      <dialog ref={dialog} className="modal-backdrop cloud-sync-dialog" aria-modal="true" aria-labelledby="cloud-sync-title"
        style={{ width: '100%', height: '100%', maxWidth: 'none', maxHeight: 'none', margin: 0, border: 0, color: 'inherit' }}
        onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}
        onClick={event => { if (!busy && event.target === event.currentTarget) onClose(); }}
        onKeyDown={event => {
          event.stopPropagation();
          if (event.key === 'Escape') { event.preventDefault(); if (!busy) onClose(); }
          if (event.key !== 'Tab') return;
          event.preventDefault();
          const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'));
          if (!buttons.length) return;
          const index = buttons.findIndex(button => button === document.activeElement);
          const next = index < 0 ? (event.shiftKey ? buttons.length - 1 : 0)
            : (index + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length;
          buttons[next].focus();
        }}>
        <div className="modal">
          <h2 ref={title} tabIndex={-1} id="cloud-sync-title">Cloud sync</h2>
          <p>{status.phase === 'synced' ? 'Your event changes are saved in the cloud.' : 'Local changes stay on this device until the cloud accepts them.'}</p>
          {status.error && <p role="status">{status.error}</p>}
          {status.conflicts.map((conflict) => (
            <section key={conflict.eventId} style={{ border: '1px solid var(--border)', borderRadius: 12, padding: 16, marginTop: 16 }}>
              <h3>{conflict.name}</h3>
              <p>{conflict.message}</p>
              <p>Keep a separate local recovery copy, then load the latest cloud version. Recovery copies appear in Archived events and are never published automatically.</p>
              <div className="modal-actions" style={{ flexWrap: 'wrap' }}>
                <button className="btn" disabled={busy !== null} onClick={() => {
                  const draft = getCloudSyncDraft(conflict.eventId);
                  if (draft) downloadJsonFile('padel-local-recovery.json', toExportJson(draft));
                  else setMessage('This draft is unavailable. Reload the event list and try again.');
                }}>Download local draft</button>
                <button className="btn primary" disabled={busy !== null} onClick={() => { void recover(conflict.eventId); }}>
                  {busy === conflict.eventId ? 'Saving recovery copy…' : conflict.deleted ? 'Keep local copy and close deleted event' : 'Keep local copy and load cloud'}
                </button>
              </div>
            </section>
          ))}
          {message && <p role="status">{message}</p>}
          <div className="modal-actions">
            <button className="btn" disabled={busy !== null} onClick={async () => {
              setBusy('retry'); setMessage('');
              try {
                const result = await retryCloudSync();
                setMessage(result.ok ? 'Your changes are synced.' : result.error ?? 'Changes are still waiting to sync. Review any conflicts above.');
              } finally { setBusy(null); }
            }}>{busy === 'retry' ? 'Retrying…' : 'Retry sync'}</button>
            <button className="btn" disabled={busy !== null} onClick={onClose}>Done</button>
          </div>
        </div>
      </dialog>
    </Portal>
  );
}
