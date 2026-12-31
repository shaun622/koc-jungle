import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ResultsExportButton } from '@/components/ResultsExportButton';
import { completedResultsEvent } from './fixtures/resultsEvent';

const mocks = vi.hoisted(() => ({ shareFileBlob: vi.fn() }));
vi.mock('@/lib/share', () => mocks);

describe('results export action', () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.shareFileBlob.mockResolvedValue({ ok: true }); });
  afterEach(cleanup);

  it('provides a CSV file for direct web delivery', async () => {
    render(<ResultsExportButton event={completedResultsEvent()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(mocks.shareFileBlob).toHaveBeenCalledTimes(1));
    const [blob, options] = mocks.shareFileBlob.mock.calls[0];
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('text/csv;charset=utf-8');
    const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(blob);
    });
    expect(Array.from(new Uint8Array(bytes).slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    expect(options).toEqual({ filename: 'Monday-KoC-2026-12-28-results.csv', title: 'Monday KoC results', downloadOnWeb: true });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Export CSV' })).toBeEnabled());
  });

  it('hides exports for live, unsupported and empty events', () => {
    const event = completedResultsEvent();
    const view = render(<ResultsExportButton event={{ ...event, status: 'round-in-progress' }} />);
    expect(screen.queryByRole('button')).toBeNull();
    view.rerender(<ResultsExportButton event={{ ...event, format: 'round-robin' }} />);
    expect(screen.queryByRole('button')).toBeNull();
    view.rerender(<ResultsExportButton event={{ ...event, rounds: [] }} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('reports failures, allows retry and clears the message after success', async () => {
    mocks.shareFileBlob.mockResolvedValueOnce({ ok: false, error: 'Storage unavailable. Try again.' });
    render(<ResultsExportButton event={completedResultsEvent()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Storage unavailable. Try again.');
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(mocks.shareFileBlob).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not deliver invalid results and presents the serializer error', async () => {
    const event = completedResultsEvent();
    event.rounds[0].startedAt = Number.NaN;
    render(<ResultsExportButton event={event} />);
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('date of play');
    expect(mocks.shareFileBlob).not.toHaveBeenCalled();
  });
});
