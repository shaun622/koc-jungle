import { useEffect, useRef, useState } from 'react';
import { MAX_SEED_FILE_BYTES, proposeSeeding, type SeedProposal } from '@/logic/seedImport';
import { useEventStore } from '@/store/eventStore';
import { teamLabelShort, teamPlayersLabel } from '@/store/selectors';
import type { Court, EventState } from '@/types/domain';

interface Props {
  event: EventState;
  order: string[];
  courts: Court[];
  onClose: () => void;
}

export function SeedImportDialog({ event, order, courts, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [snapshot] = useState(event);
  const [preview, setPreview] = useState<SeedProposal[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const stale = event !== snapshot;
  const teams = new Map(snapshot.teams.map((t) => [t.id, t]));
  const manualCount = preview?.filter((row) => row.average === null).length ?? 0;

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  const readFile = async (file: File) => {
    setReading(true);
    setPreview(null);
    setError(null);
    try {
      if (file.size > MAX_SEED_FILE_BYTES) throw new Error('Choose a CSV of 256 KiB or less.');
      const text = await file.text();
      setPreview(proposeSeeding(text, order.map((id) => teams.get(id)!)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read this file. Choose another CSV.');
    } finally {
      setReading(false);
    }
  };

  const apply = () => {
    const store = useEventStore.getState();
    // Check the store itself in case a sync arrived between render and click.
    if (!preview || store.event !== snapshot || snapshot.status !== 'seeding' || snapshot.qualifier) return;
    store.reorderSeeding(preview.map((row) => row.teamId));
    onClose();
  };

  return (
    <dialog ref={dialog} className="modal seed-import" aria-labelledby="seed-import-title" onCancel={onClose}>
      <h2 id="seed-import-title">{preview && !stale ? 'Review starting courts' : 'Import player averages'}</h2>
      {stale ? (
        <p role="alert">The event changed. Close this preview and import again to use the latest teams.</p>
      ) : (
        <>
          {preview ? (
            <>
              <p role="status">
                {preview.length - manualCount} of {preview.length} teams matched.{' '}
                {manualCount > 0 && 'Teams marked Manual keep their places. '}
                You can still swap teams before Round 1.
              </p>
              <div className="seed-proposal" tabIndex={0} aria-label="Proposed courts and team averages">
                {courts.map((court, i) => (
                  <section key={court.id}>
                    <h3>{court.name}</h3>
                    {preview.slice(i * 2, i * 2 + 2).map(({ teamId, average, issue }) => {
                      const team = teams.get(teamId)!;
                      return (
                        <div className="seed-proposal-team" key={teamId}>
                          <div>
                            {teamLabelShort(team)}
                            {team.name && <small>{teamPlayersLabel(team)}</small>}
                            {issue && <small className="seed-issue">{issue}</small>}
                          </div>
                          {average === null ? <span className="seed-issue">Manual</span> :
                            <span>{Number(average.toFixed(2))}</span>}
                        </div>
                      );
                    })}
                  </section>
                ))}
              </div>
            </>
          ) : (
            <>
              <p>Choose a CSV with each player's average court points per night. Use the same names as your roster.</p>
              <code>player_name,average_court_points<br />Sam Patel,17.5<br />Alex Green,22</code>
              <p>Teams are ordered by the mean of both partners’ averages. Teams with missing or duplicate names stay in place for you to position. Everyone starts on zero.</p>
            </>
          )}
          <input
            ref={picker}
            type="file"
            hidden
            accept=".csv,text/csv"
            aria-label="Player averages CSV"
            disabled={reading}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void readFile(file);
            }}
          />
          {error && <p className="seed-issue" role="alert">{error}</p>}
        </>
      )}
      <div className="modal-actions">
        <button type="button" className="btn ghost" onClick={onClose}>{stale ? 'Close' : 'Cancel'}</button>
        {!stale && (
          <button type="button" className={preview ? 'btn' : 'btn primary'}
            onClick={() => picker.current?.click()} disabled={reading}>
            {reading ? 'Reading…' : preview ? 'Change file' : 'Choose CSV'}
          </button>
        )}
        {!stale && preview && (
          <button type="button" className="btn primary" onClick={apply}>Apply order</button>
        )}
      </div>
    </dialog>
  );
}
