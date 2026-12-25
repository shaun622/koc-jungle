import { useState } from 'react';
import { getCloudSyncDraft, resolveCloudSyncConflict, retryCloudSync, useCloudSyncStatus } from '@/store/cloudSync';
import { downloadJsonFile, toExportJson } from '@/utils/exportImport';
import { Portal } from './Portal';

export function CloudSyncDialog({ onClose }: { onClose: () => void }) {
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
      <div className="modal-backdrop" onClick={(event) => { if (!busy && event.target === event.currentTarget) onClose(); }}>
        <div className="modal" role="dialog" aria-modal="true" aria-labelledby="cloud-sync-title">
          <h2 id="cloud-sync-title">Cloud sync</h2>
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
      </div>
    </Portal>
  );
}
