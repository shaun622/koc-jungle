import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEventStore } from '@/store/eventStore';
import { LeaderboardScreen } from '@/routes/LeaderboardScreen';
import { DisplayScreen } from '@/routes/DisplayScreen';
import { completedResultsEvent } from './fixtures/resultsEvent';

const mocks = vi.hoisted(() => ({ shareFileBlob: vi.fn(), shareResults: vi.fn() }));
vi.mock('@/lib/share', () => ({ shareFileBlob: mocks.shareFileBlob }));
vi.mock('@/utils/shareCard', () => ({ shareResults: mocks.shareResults }));
vi.mock('@/hooks/useAnnouncements', () => ({ useAnnouncements: () => undefined }));
vi.mock('@/hooks/useKeepAwake', () => ({ useKeepAwake: () => undefined }));
vi.mock('@/hooks/useIsMobileDisplay', () => ({ useIsMobileDisplay: () => true }));
vi.mock('@/components/AppMenu', () => ({ AppMenu: () => null }));
vi.mock('@/components/SettingsModal', () => ({ SettingsModal: () => null }));
vi.mock('@/components/MobileDisplay', () => ({ MobileDisplay: () => <div>Completed court display</div> }));
vi.mock('@/components/TvCompleteView', () => ({ TvCompleteView: () => <div>Completed court display</div> }));

describe('results export entry points', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.shareFileBlob.mockResolvedValue({ ok: true });
    mocks.shareResults.mockResolvedValue({ ok: true });
    useEventStore.setState({ event: completedResultsEvent(), lastError: null, hydrated: true });
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it('exports from standings and hides the action while correcting points', async () => {
    render(<LeaderboardScreen />);
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(mocks.shareFileBlob).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Edit points' }));
    expect(screen.queryByRole('button', { name: 'Export CSV' })).toBeNull();
    const points = screen.getAllByRole('textbox');
    fireEvent.change(points[0], { target: { value: '30' } });
    fireEvent.blur(points[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeEnabled();
    expect(useEventStore.getState().event?.teams.find((team) => team.id === 'a')?.pointsOverride).toBe(30);
  });

  it('exposes a toolbar export and preserves image sharing', async () => {
    render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><DisplayScreen /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(mocks.shareFileBlob).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Share results' }));
    await waitFor(() => expect(mocks.shareResults).toHaveBeenCalledTimes(1));
    expect(mocks.shareResults).toHaveBeenCalledWith(useEventStore.getState().event);
    fireEvent.click(screen.getByRole('button', { name: 'Edit points' }));
    expect(screen.queryByRole('button', { name: 'Export CSV' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeEnabled();
  });

  it.each([LeaderboardScreen, DisplayScreen])('offers no export for a finished event with only excluded scores', (Screen) => {
    const event = completedResultsEvent();
    event.completionReason = 'no-results';
    event.rounds[0].completedAt = undefined;
    event.rounds[0].excludedReason = 'ended-early';
    useEventStore.setState({ event, lastError: null });
    render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><Screen /></MemoryRouter>);
    expect(screen.queryByRole('button', { name: 'Export CSV' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Share results' })).toBeNull();
    expect(mocks.shareFileBlob).not.toHaveBeenCalled();
  });
});
