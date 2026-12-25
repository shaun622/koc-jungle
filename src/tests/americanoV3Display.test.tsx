import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { DisplayScreen } from '@/routes/DisplayScreen';
import { useEventStore } from '@/store/eventStore';
import { addAmericanoParticipantV3, createAmericanoEventV3, previewAmericanoScheduleV3, startAmericanoEventV3, updateAmericanoConfigV3 } from '@/logic/americanoV3/runtime';
import { computeAmericanoStandingsV3 } from '@/logic/americanoV3/standings';
import type { AmericanoEventStateV3 } from '@/logic/americanoV3/types';
import { getUpdateGuard } from '@/hooks/useUpdateGuard';

async function liveV3() {
  let event = createAmericanoEventV3('V3 event night', 'rotating', 1);
  event = updateAmericanoConfigV3(event, { scheduleKind: 'custom', customRounds: 1, ranking: { tiebreak: 'shared', championship: 'golden-point' } });
  for (const name of ['Ari', 'Bo', 'Cam', 'Dee']) event = addAmericanoParticipantV3(event, name);
  return startAmericanoEventV3(await previewAmericanoScheduleV3(event, { seed: 82, acknowledgeUnevenAppearances: true }));
}

function renderDisplay() {
  return render(<MemoryRouter><DisplayScreen /></MemoryRouter>);
}

afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
  useEventStore.setState({ event: null });
});

describe('Americano v3 event-night UI', () => {
  it('requires reconfirming a changed confirmed score before round end and protects the draft from refresh', async () => {
    const event = await liveV3();
    act(() => useEventStore.setState({ event: event as never }));
    renderDisplay();
    const inputs = screen.getAllByRole('spinbutton');
    fireEvent.change(inputs[0], { target: { value: '24' } });
    fireEvent.change(inputs[1], { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm result' }));
    expect(screen.getByRole('button', { name: 'End final round' })).toBeEnabled();
    expect(getUpdateGuard()).toBeNull();
    fireEvent.change(inputs[0], { target: { value: '23' } });
    fireEvent.change(inputs[1], { target: { value: '1' } });
    expect(screen.getByText('UNSAVED CHANGES')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'End final round' })).toBeDisabled();
    expect(getUpdateGuard()).toMatch(/score you are editing/i);
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(inputs[0]).toHaveValue(24);
    expect(inputs[1]).toHaveValue(0);
    expect(screen.getByRole('button', { name: 'End final round' })).toBeEnabled();
    fireEvent.change(inputs[0], { target: { value: '23' } });
    fireEvent.change(inputs[1], { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm result' }));
    fireEvent.click(screen.getByRole('button', { name: 'End final round' }));
    expect(await screen.findByText(/Two entrants are tied for first/)).toBeInTheDocument();
    const completed = useEventStore.getState().event as unknown as AmericanoEventStateV3;
    expect(completed.rounds[0].matches[0].result).toEqual({ kind: 'rally', scoreA: 23, scoreB: 1 });
    expect(completed.status).toBe('complete');
    expect(getUpdateGuard()).toBeNull();
  });

  it('scores and completes a round, resolves an exact two-way tie, and keeps final points separate', async () => {
    const event = await liveV3();
    act(() => useEventStore.setState({ event: event as never }));
    renderDisplay();
    const match = event.rounds[0].matches[0];
    const sideA = match.sideA.playerIds.map((id) => event.participants.find((row) => row.id === id)!.name).join(' & ');
    const sideB = match.sideB.playerIds.map((id) => event.participants.find((row) => row.id === id)!.name).join(' & ');

    fireEvent.change(screen.getByLabelText(`${sideA} rally score`), { target: { value: '24' } });
    fireEvent.change(screen.getByLabelText(`${sideB} rally score`), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm result' }));
    fireEvent.click(screen.getByRole('button', { name: 'End final round' }));

    expect(await screen.findByText(/Two entrants are tied for first/)).toBeInTheDocument();
    const standingsBefore = computeAmericanoStandingsV3(useEventStore.getState().event as never);
    const [leaderA, leaderB] = standingsBefore.filter((row) => row.rank === 1);
    expect(leaderA).toBeTruthy();
    expect(leaderB).toBeTruthy();

    const supportA = match.sideB.playerIds[0];
    const supportB = match.sideB.playerIds[1];
    fireEvent.change(screen.getByLabelText(new RegExp(`Support for side A`)), { target: { value: supportA } });
    fireEvent.change(screen.getByLabelText(new RegExp(`Support for side B`)), { target: { value: supportB } });
    fireEvent.click(screen.getByLabelText('Support partners do not earn points or places from this final.'));
    fireEvent.click(screen.getByRole('button', { name: 'Prepare final' }));
    expect(await screen.findByText(/Final ready:/)).toBeInTheDocument();

    const finalPanel = screen.getByRole('region', { name: /Championship final/ });
    fireEvent.click(within(finalPanel).getByRole('button', { name: /Side A ·/ }));
    fireEvent.click(within(finalPanel).getByRole('button', { name: 'Confirm final' }));

    await waitFor(() => {
      const current = useEventStore.getState().event as unknown as AmericanoEventStateV3 | null;
      expect(current?.championshipFinal?.outcome?.kind).toBe('golden-point');
    });
    const finalStandings = computeAmericanoStandingsV3(useEventStore.getState().event as never);
    expect(finalStandings.map((row) => row.total)).toEqual(standingsBefore.map((row) => row.total));
    expect(screen.getByText(/SEPARATE DECIDER · NO STANDINGS POINTS/)).toBeInTheDocument();
  });

  it('lets the mirrored iPad screen enter and confirm scores, including older tv links', async () => {
    window.history.replaceState({}, '', '/?tv=1');
    const event = await liveV3();
    act(() => useEventStore.setState({ event: event as never }));
    renderDisplay();

    const match = event.rounds[0].matches[0];
    const sideA = match.sideA.playerIds.map((id) => event.participants.find((row) => row.id === id)!.name).join(' & ');
    const sideB = match.sideB.playerIds.map((id) => event.participants.find((row) => row.id === id)!.name).join(' & ');
    expect(screen.queryByText(/SPECTATOR/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open read-only TV view' })).not.toBeInTheDocument();
    const a = screen.getByLabelText(`${sideA} rally score`);
    const b = screen.getByLabelText(`${sideB} rally score`);
    expect(a).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: `Increase ${sideA} score` }));
    expect(a).toHaveValue(1);
    expect(b).toHaveValue(0);
    fireEvent.click(screen.getByRole('button', { name: `Increase ${sideB} score` }));
    expect(b).toHaveValue(1);
    fireEvent.click(screen.getByRole('button', { name: `Decrease ${sideA} score` }));
    expect(a).toHaveValue(0);
    fireEvent.change(a, { target: { value: '23' } });
    expect(screen.getByRole('button', { name: 'Confirm result' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm result' }));
    expect(screen.getByText('1/1 confirmed')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'End final round' }));
    expect((useEventStore.getState().event as unknown as AmericanoEventStateV3).status).toBe('complete');
  });
});
