import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SeedingScreen } from '@/routes/SeedingScreen';
import { SetupScreen } from '@/routes/SetupScreen';
import { flushEventCatalogPersistence, useEventStore } from '@/store/eventStore';
import { useEventCatalogStore } from '@/store/eventCatalog';
import { getLocalEventRecord } from '@/store/eventRepository';
import { leaderboard } from '@/store/selectors';
import { templateToEventState } from '@/store/templates';
import { MAX_SEED_FILE_BYTES } from '@/logic/seedImport';
import { eventRoute } from '@/lib/eventRoutes';

const state = useEventStore.getState;
const current = () => state().event!;
const order = () => current().pendingAssignments?.flatMap((p) => [p.teamAId, p.teamBId]);
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const ratings = 'player_name,average_court_points\nA1,0\nA2,2\nC1,12\nC2,4\nD1,20\nD2,22';

function openPreview() {
  state().setQualifierEnabled(false);
  state().skipQualifierToSeeding();
  renderCourts('seeding');
}

function renderCourts(route: 'setup' | 'seeding') {
  const eventId = current().id;
  return render(
    <MemoryRouter initialEntries={[eventRoute(eventId, route)]}>
      <Routes>
        <Route path={eventRoute(eventId, 'setup')} element={<SetupScreen />} />
        <Route path={eventRoute(eventId, 'seeding')} element={<SeedingScreen />} />
        <Route path={eventRoute(eventId, 'display')} element={<div>Playing</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

function pickFile(text: string) {
  const file = new File([text], 'averages.csv', { type: 'text/csv' });
  // jsdom doesn't implement Blob.text or the dialog top layer.
  Object.assign(file, { text: async () => text });
  fireEvent.change(screen.getByLabelText('Player averages CSV'), { target: { files: [file] } });
}

beforeEach(async () => {
  await flushEventCatalogPersistence();
  await useEventCatalogStore.getState().initialize();
  for (const { id } of useEventCatalogStore.getState().events) {
    await useEventCatalogStore.getState().deleteLocalEvent(id);
  }
  state().resetEvent();
  localStorage.clear();
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  state().createEvent('Monday');
  state().setCourts([
    { id: 'low', name: 'Court 5', position: 1, pointValue: 3 },
    { id: 'top', name: 'Centre Court', position: 2, pointValue: 10 },
  ]);
  state().addTeams(['A', 'B', 'C', 'D'].map((name) => ({ name, player1: name + '1', player2: name + '2' })));
});

afterEach(async () => {
  cleanup();
  await flushEventCatalogPersistence();
  state().resetEvent();
  vi.restoreAllMocks();
});

describe('Starting courts', () => {
  it('starts a new night on zero even if a saved roster contains a historical correction', () => {
    state().setPointsOverride(current().teams[0].id, 42);
    const oldEvent = current();
    state().loadEvent(templateToEventState({ ...oldEvent, savedAt: Date.now() }));
    state().skipQualifierToSeeding();
    state().lockSeedingAndStartRound1();
    expect(leaderboard(current()).map((row) => row.total)).toEqual([0, 0, 0, 0]);
    expect(oldEvent.teams[0].pointsOverride).toBe(42);
  });

  it('skips qualification from setup, swaps just two seeds, and starts the exact preview', async () => {
    const [a, b, c, d] = current().teams.map((t) => t.id);
    renderCourts('setup');
    expect(screen.getByLabelText('Starting courts')).toHaveValue('qualifier');
    fireEvent.change(screen.getByLabelText('Starting courts'), { target: { value: 'manual' } });
    fireEvent.click(button(/Continue to seeding/));
    await screen.findByText('Seeding preview');
    expect(current().qualifier).toBeUndefined();
    expect(screen.getByText(/Court 5 takes the last two/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Randomise this tie')).toBeNull();
    fireEvent.click(button('Swap A, seed 1'));
    expect(button(/Lock seeding/)).toBeDisabled();
    fireEvent.click(button('Cancel swap'));
    expect(order()).toEqual([a, b, c, d]);
    fireEvent.click(button('Swap A, seed 1'));
    fireEvent.click(button('Swap D, seed 4'));
    expect(order()).toEqual([d, b, c, a]);
    await flushEventCatalogPersistence();
    const saved = await getLocalEventRecord(current().id);
    expect(saved?.state.pendingAssignments).toEqual(current().pendingAssignments);
    expect(useEventCatalogStore.getState().activeEventId).toBe(current().id);
    fireEvent.click(button(/Lock seeding/));
    expect(current().rounds[0].matches).toMatchObject([
      { courtId: 'top', teamAId: d, teamBId: b, scoreA: 0, scoreB: 0 },
      { courtId: 'low', teamAId: c, teamBId: a, scoreA: 0, scoreB: 0 },
    ]);
    expect(await screen.findByText('Playing')).toBeInTheDocument();
  });

  it('shows unmatched names and keeps their slot, allows adjustments, and never imports points', async () => {
    openPreview();
    const teams = current().teams;
    const [a, b, c, d] = teams.map((t) => t.id);
    fireEvent.click(button('Import averages'));
    pickFile(ratings);
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByText(/3 of 4 teams matched/);
    expect(within(dialog).getByText(/Missing average for B1/)).toBeInTheDocument();
    expect(within(dialog).getAllByRole('heading', { level: 3 }).map((h) => h.textContent))
      .toEqual(['Centre Court', 'Court 5']);
    expect(order()).toEqual([a, b, c, d]);
    fireEvent.click(button('Apply order'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(order()).toEqual([d, b, c, a]);
    expect(current().teams).toBe(teams);
    expect(current().rounds).toEqual([]);
    fireEvent.click(button('Swap B, seed 2'));
    fireEvent.click(button('Swap C, seed 3'));
    expect(order()).toEqual([d, c, b, a]);
    fireEvent.click(button(/Lock seeding/));
    expect(current().status).toBe('round-in-progress');
    expect(current().rounds[0].matches[0]).toMatchObject({ teamAId: d, teamBId: c, pointValueAtTime: 10 });
    expect(leaderboard(current()).map((row) => row.total)).toEqual([0, 0, 0, 0]);
  });

  it('allows a retry or cancel after malformed and oversized files, without changing the event', async () => {
    openPreview();
    const original = current();
    fireEvent.click(button('Import averages'));
    pickFile('event_id,rank\nx,5');
    expect(await screen.findByRole('alert')).toHaveTextContent('average_court_points');
    pickFile('a'.repeat(MAX_SEED_FILE_BYTES + 1));
    expect(await screen.findByRole('alert')).toHaveTextContent('256 KiB');
    pickFile(ratings);
    await screen.findByText('Apply order');
    fireEvent.click(button('Cancel'));
    expect(current()).toBe(original);
  });

  it('rejects stale proposals when another device changes the order', async () => {
    openPreview();
    fireEvent.click(button('Import averages'));
    pickFile(ratings);
    await screen.findByText('Apply order');
    const reversed = order()!.slice().reverse();
    act(() => state().reorderSeeding(reversed));
    expect(screen.getByRole('alert')).toHaveTextContent('event changed');
    expect(screen.queryByText('Apply order')).toBeNull();
    fireEvent.click(button('Close'));
    expect(button('Swap D, seed 1')).toBeInTheDocument();
    expect(order()).toEqual(reversed);
  });

  it('honours the existing shuffle and keeps the roster locked during seeding', () => {
    const ids = current().teams.map((t) => t.id);
    openPreview();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      fireEvent.click(button(/Randomise all/));
      expect(order()).toEqual([ids[1], ids[2], ids[3], ids[0]]);
    } finally {
      random.mockRestore();
    }
    const original = current();
    act(() => state().addTeam({ player1: 'Late', player2: 'Pair' }));
    expect(current()).toBe(original);
    expect(state().lastError).toMatch(/roster is locked/i);
    expect(button(/Lock seeding/)).toBeEnabled();
    expect(button('Import averages')).toBeInTheDocument();
  });

  it('blocks placements and import if a loaded preview no longer matches the roster size', () => {
    openPreview();
    const original = current();
    act(() => state().loadEvent({
      ...original,
      teams: [...original.teams, {
        id: 'late-team', name: 'Late pair', active: true, createdAt: Date.now(),
        players: [{ id: 'late-one', name: 'Late' }, { id: 'late-two', name: 'Pair' }],
      }],
    }));
    expect(button(/Lock seeding/)).toBeDisabled();
    expect(screen.queryByText('Import averages')).toBeNull();
    act(() => state().reopenFromSeeding());
    state().skipQualifierToSeeding();
    expect(current().status).toBe('setup');
    expect(state().lastError).toMatch(/exactly 4 teams/);
  });

  it('preserves qualifier scoring and tie controls without offering the averages import', () => {
    state().startQualifier();
    for (const match of current().qualifier!.matches) state().setQualifierScore(match.id, 8, 8);
    state().confirmQualifierResults();
    renderCourts('seeding');
    expect(screen.getAllByText('Q 8')).toHaveLength(4);
    expect(screen.getByLabelText('Randomise this tie')).toBeInTheDocument();
    expect(screen.queryByText('Import averages')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Swap / })).toBeNull();
    expect(button(/Lock seeding/)).toBeEnabled();
  });
});
