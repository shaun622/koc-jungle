import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { TvCompleteView } from '@/components/TvCompleteView';
import { useUpdateGuard } from '@/hooks/useUpdateGuard';
import { UpdatePrompt } from '@/components/UpdatePrompt';
import { useEventStore } from '@/store/eventStore';
import { finalResults } from '@/logic/finalResults';
import { type EventState } from '@/types/domain';
import fixture from './fixtures/legacy-events/koc-complete.json';

const event = fixture as EventState;
const mocks = vi.hoisted(() => ({ flush: vi.fn(), update: vi.fn(), later: vi.fn() }));
vi.mock('@/store/cloudSync', () => ({ flushCloudSync: mocks.flush }));
vi.mock('virtual:pwa-register/react', () => ({
  useRegisterSW: () => ({ needRefresh: [true, mocks.later], offlineReady: [false, vi.fn()], updateServiceWorker: mocks.update }),
}));
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('offers no champion for an empty finish, omits bronze for two teams, and honours manual totals', () => {
  const view = render(<TvCompleteView event={{ ...event, rounds: [] }} />);
  expect(screen.getByText('No results recorded')).toBeVisible();
  expect(screen.queryByText('Champions')).toBeNull();
  view.rerender(<TvCompleteView event={event} />);
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
  expect(screen.getAllByRole('table')).toHaveLength(1);
  expect(document.querySelector('video')).toBeNull();
  expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
  const changed = { ...event, teams: event.teams.map(t => t.name === 'Bravo' ? { ...t, pointsOverride: 100 } : t) };
  view.rerender(<TvCompleteView event={changed} />);
  expect(finalResults(changed)[0].label).toBe('Bravo');
  expect(screen.getByRole('heading', { name: 'Bravo' })).toBeVisible();
});

it('labels the confirmation, traps tab order and restores focus to its trigger', () => {
  const trigger = document.createElement('button');
  document.body.appendChild(trigger);
  trigger.focus();
  const cancel = vi.fn();
  const view = render(<ConfirmDialog open title="End game?" message="Scores will lock" onConfirm={vi.fn()} onCancel={cancel} />);
  const dialog = screen.getByRole('dialog', { name: 'End game?' });
  const [back, confirm] = within(dialog).getAllByRole('button');
  expect(back).toHaveFocus();
  fireEvent.keyDown(back, { key: 'Tab', shiftKey: true });
  expect(confirm).toHaveFocus();
  fireEvent.keyDown(confirm, { key: 'Tab' });
  expect(back).toHaveFocus();
  fireEvent.keyDown(back, { key: 'Escape' });
  expect(cancel).toHaveBeenCalledOnce();
  view.unmount();
  expect(trigger).toHaveFocus();
  trigger.remove();
});

function Draft({ reason }: { reason: string | null }) {
  useUpdateGuard(reason);
  return <UpdatePrompt />;
}

it('defers a worker update for a draft or an active game and leaves Later available', () => {
  const view = render(<Draft reason="Save team" />);
  expect(screen.getByText('Refresh')).toBeDisabled();
  expect(screen.getByText('Later')).toBeEnabled();
  act(() => useEventStore.setState({ event: { ...event, status: 'round-in-progress' } }));
  view.rerender(<Draft reason={null} />);
  expect(screen.getByText('Refresh')).toBeDisabled();
  act(() => useEventStore.setState({ event: null }));
  expect(screen.getByText('Refresh')).toBeEnabled();
  expect(mocks.flush).not.toHaveBeenCalled();
});

it('holds an update after a failed sync and rechecks drafts that start during the next flush', async () => {
  mocks.flush.mockResolvedValueOnce({ ok: false });
  const view = render(<Draft reason={null} />);
  fireEvent.click(screen.getByText('Refresh'));
  expect(await screen.findByText(/Sync is incomplete/)).toBeVisible();
  expect(mocks.update).not.toHaveBeenCalled();
  let done!: () => void;
  mocks.flush.mockReturnValueOnce(new Promise(resolve => { done = () => resolve({ ok: true }); }));
  fireEvent.click(screen.getByText('Refresh'));
  view.rerender(<Draft reason="Finish the score" />);
  await act(async () => done());
  expect(mocks.update).not.toHaveBeenCalled();
  expect(screen.getByText('Refresh')).toBeDisabled();
});
