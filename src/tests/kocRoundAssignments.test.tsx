import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useEventStore, flushEventCatalogPersistence } from '@/store/eventStore';
import { parseEventState } from '@/utils/eventSchema';
import { DisplayScreen } from '@/routes/DisplayScreen';
import { ErrorBanner } from '@/components/ErrorBanner';
import type { EventState } from '@/types/domain';

vi.mock('@/components/AppMenu', () => ({ AppMenu: () => createElement('button', null, 'Menu') }));
vi.mock('@/lib/haptics', () => ({ hapticTick: vi.fn() }));

const store = () => useEventStore.getState();
function live(final = false): EventState {
  store().createEvent('Synthetic legacy regression', 'koc');
  store().setCourts([1, 2].map(position => ({ id: `c${position}`, position, name: `Court ${position}`, pointValue: 5 })));
  store().addTeams(['A', 'B', 'C', 'D'].map(name => ({ name, player1: `${name}1`, player2: `${name}2` })));
  store().updateSettings({ roundsTotal: final ? 1 : 3, soundOnTimerEnd: false, announceRoundStart: false });
  store().skipQualifierToSeeding(); store().lockSeedingAndStartRound1();
  for (const match of store().event!.rounds[0].matches) store().setMatchScore(match.id, 5, 3);
  return store().event!;
}
function loadLegacy(event: EventState) {
  const restored = parseEventState(JSON.parse(JSON.stringify(event))) as EventState;
  store().loadEvent(restored);
  return restored;
}
function rejected(event: EventState) {
  const restored = loadLegacy(event);
  expect(() => store().endRound()).not.toThrow();
  expect(store().event).toBe(restored);
  expect(store().lastError).toMatch(/round does not match.*teams and courts/i);
  expect(store().lastError).toMatch(/Export a backup.*resetting play/i);
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({ matches: false, media: query, onchange: null, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn() })));
});
afterEach(async () => {
  cleanup(); await flushEventCatalogPersistence();
  useEventStore.setState({ event: null, lastError: null }); vi.unstubAllGlobals();
});

it.each([false, true])('preserves scores and blocks a loaded missing-court round, final=%s', final => {
  const event = live(final);
  event.rounds[0].matches.pop();
  rejected(event);
});
it.each(['duplicate court', 'unknown court', 'duplicate team', 'unknown team', 'inactive team', 'extra active team', 'missing courts'])('rejects a loaded %s without mutating it', kind => {
  const event = live(true);
  const [first, second] = event.rounds[0].matches;
  if (kind === 'duplicate court') second.courtId = first.courtId;
  if (kind === 'unknown court') first.courtId = 'unknown-court';
  if (kind === 'duplicate team') second.teamAId = first.teamAId;
  if (kind === 'unknown team') first.teamAId = 'unknown-team';
  if (kind === 'inactive team') event.teams[0].active = false;
  if (kind === 'extra active team') event.teams.push({ ...event.teams[0], id: 'extra-team' });
  if (kind === 'missing courts') event.courts = [];
  rejected(event);
});
it('also protects legacy KoC events without a format field', () => {
  const event = live(); delete event.format;
  event.rounds[0].matches.pop(); rejected(event);
});
it.each([false, true])('preserves valid KoC progression, final=%s', final => {
  live(final); store().endRound();
  expect(store().event!.status).toBe(final ? 'complete' : 'between-rounds');
  expect(store().event!.rounds[0].completedAt).toBeTypeOf('number');
  expect(store().lastError).toBeNull();
});
it('keeps a valid explicitly confirmed 0–0 result', () => {
  const event = live(true);
  for (const match of event.rounds[0].matches) { store().setMatchScore(match.id, 0, 0); store().nominateTieWinner(match.id, match.teamAId); }
  store().endRound(); expect(store().event!.status).toBe('complete');
});
it('leaves a final round-robin round with fewer matches than courts supported', () => {
  const event = live(true); event.format = 'round-robin';
  event.rounds[0].matches.pop();
  const only = event.rounds[0].matches[0];
  event.teams = event.teams.filter(team => [only.teamAId, only.teamBId].includes(team.id));
  event.formatConfig = { groups: [[only.teamAId, only.teamBId]], groupSize: 2 };
  store().loadEvent(event);
  store().endRound(); expect(store().event!.status).toBe('complete');
  expect(store().lastError).toBeNull();
});
it('leaves bracket waves with repeated courts supported', () => {
  const event = live(true); event.format = 'bracket';
  event.rounds[0].matches[1].courtId = event.rounds[0].matches[0].courtId;
  event.rounds[0].matches[1].wave = 1; store().loadEvent(event);
  store().endRound(); expect(store().event!.rounds[0].currentWave).toBe(1);
  expect(store().event!.status).toBe('round-in-progress');
  expect(store().lastError).toBeNull();
});
it('shows the actionable error through the actual live display and app ErrorBanner', () => {
  const event = live(); event.rounds[0].matches.pop(); loadLegacy(event);
  render(createElement(MemoryRouter, null, createElement(ErrorBanner), createElement(DisplayScreen)));
  const end = screen.getByRole('button', { name: 'End round' });
  expect(end).toBeEnabled();
  fireEvent.click(end);
  expect(screen.getByRole('alert')).toBeVisible();
  expect(screen.getByRole('alert')).toHaveTextContent(/Export a backup before resetting play/i);
  expect(store().event!.status).toBe('round-in-progress');
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss error' }));
  expect(screen.queryByRole('alert')).toBeNull();
});
