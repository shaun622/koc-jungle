import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SetupScreen } from '@/routes/SetupScreen';
import { MobileDisplay } from '@/components/MobileDisplay';
import { LeaderboardScreen } from '@/routes/LeaderboardScreen';
import { buildDemoEvent } from '@/logic/demoData';
import { getUpdateGuard } from '@/hooks/useUpdateGuard';
import { useEventStore } from '@/store/eventStore';
import { KOC_RANKING_ORDER } from '@/logic/kocRules';

vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: null, cloudEnabled: false }) }));
vi.mock('@/components/EventSignupPanel', () => ({ EventSignupPanel: () => null }));
vi.mock('@/lib/haptics', () => ({ hapticTick: vi.fn() }));

function setup() {
  const event = buildDemoEvent();
  event.format = 'koc';
  event.settings.announceRoundStart = false;
  useEventStore.setState({ event, lastError: null });
  return event;
}

afterEach(() => { cleanup(); useEventStore.setState({ event: null }); });

describe('KoC setup and score accessibility', () => {
  it('associates visible field labels and protects unfinished team entry', () => {
    setup();
    render(<MemoryRouter><SetupScreen /></MemoryRouter>);
    for (const label of ['Event name', 'Venue', 'Round duration', 'Total rounds', 'Tie rule', 'Warning flash at', 'Qualifier scored in', 'Points to']) {
      expect(screen.getByLabelText(label)).toBeInTheDocument();
    }
    expect(screen.getByRole('switch', { name: 'Buzzer on timer end' })).toHaveAttribute('aria-checked', 'true');
    fireEvent.change(screen.getByLabelText('New team player A'), { target: { value: 'Unfinished player' } });
    expect(getUpdateGuard()).toMatch(/team you are entering/i);
    fireEvent.click(screen.getByRole('button', { name: 'Clear team draft' }));
    expect(getUpdateGuard()).toBeNull();
    expect(screen.queryByRole('option', { name: /^Split points$/ })).not.toBeInTheDocument();
  });

  it('offers substitutions while disabling roster membership changes after setup', () => {
    const event = setup();
    useEventStore.setState({ event: { ...event, status: 'qualifier' } });
    render(<MemoryRouter><SetupScreen /></MemoryRouter>);
    expect(screen.queryByRole('button', { name: '+ Add team' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Remove team completely' }).every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
    expect(screen.getAllByRole('button', { name: 'Edit team' }).every((button) => !(button as HTMLButtonElement).disabled)).toBe(true);
    expect(screen.getByText(/Use Edit team to substitute player names/i)).toBeInTheDocument();
  });

  it('names every mobile score action with its team and court and announces the resulting score', () => {
    setup();
    act(() => { useEventStore.getState().skipQualifierToSeeding(); useEventStore.getState().lockSeedingAndStartRound1(); });
    const event = useEventStore.getState().event!;
    render(<MemoryRouter><MobileDisplay event={event} /></MemoryRouter>);
    expect(screen.getAllByRole('button', { name: /^Add one game for .+ on .+/ })).toHaveLength(14);
    expect(screen.getAllByRole('button', { name: /^Subtract one game for .+ on .+/ })).toHaveLength(14);
    expect(screen.getAllByRole('status', { name: /on .+, 0 games$/ })).toHaveLength(14);
    expect(screen.getAllByRole('button', { name: /^Confirm played 0–0 on / })).toHaveLength(7);
  });

  it('explains the implemented tiebreak chain and manual point adjustments beside history', () => {
    const initial = setup();
    initial.teams[0].pointsOverride = 99;
    act(() => {
      useEventStore.getState().updateSettings({ roundsTotal: 1 });
      useEventStore.getState().skipQualifierToSeeding();
      useEventStore.getState().lockSeedingAndStartRound1();
      for (const match of useEventStore.getState().event!.rounds[0].matches) {
        useEventStore.getState().setMatchScore(match.id, 5, 3);
      }
      useEventStore.getState().endRound();
    });
    render(<MemoryRouter><LeaderboardScreen /></MemoryRouter>);
    expect(screen.getByText(KOC_RANKING_ORDER)).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button').find((button) => button.textContent?.includes(initial.teams[0].players[0].name))!);
    expect(screen.getByRole('region', { name: 'Ranking explanation' })).toHaveTextContent('99 points');
    expect(screen.getByText(/points total includes an organizer adjustment of \+90/i)).toBeInTheDocument();
  });
});
