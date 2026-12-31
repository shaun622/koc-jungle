import { useState } from 'react';
import type { EventState } from '@/types/domain';
import { shareFileBlob } from '@/lib/share';
import { canExportResults, resultsCsvFilename, toResultsCsv } from '@/utils/resultsCsv';
import './ResultsExportButton.css';

export function ResultsExportButton({ event, className = 'btn' }: {
  event: EventState;
  className?: string;
}) {
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!canExportResults(event)) return null;

  const exportResults = async () => {
    setExporting(true);
    setError(null);
    try {
      const blob = new Blob(['\uFEFF', toResultsCsv(event)], { type: 'text/csv;charset=utf-8' });
      const result = await shareFileBlob(blob, {
        filename: resultsCsvFilename(event),
        title: `${event.name} results`,
        downloadOnWeb: true,
      });
      if (!result.ok) setError(result.error ?? 'Could not export the results. Try again.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not export the results. Try again.');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="results-export">
      <button className={className} type="button" onClick={exportResults} disabled={exporting}>
        {exporting ? 'Exporting…' : 'Export CSV'}
      </button>
      {error && <span className="results-export-error" role="alert">{error}</span>}
    </div>
  );
}
