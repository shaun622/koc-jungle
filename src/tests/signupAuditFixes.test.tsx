import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readTournamentPairReceipt, TournamentPublicError } from '@/lib/tournamentPublic';

const mocks = vi.hoisted(() => ({ getPublicSignup: vi.fn(), registerPublicTeam: vi.fn(), joinPublicSingle: vi.fn(), loadPublicTournament: vi.fn(), submitPublicTournamentPair: vi.fn() }));
vi.mock('@/lib/signups', async (original) => ({ ...await original<typeof import('@/lib/signups')>(), ...mocks }));
vi.mock('@/lib/tournamentPublic', async (original) => ({ ...await original<typeof import('@/lib/tournamentPublic')>(), loadPublicTournament: mocks.loadPublicTournament, submitPublicTournamentPair: mocks.submitPublicTournamentPair }));
vi.mock('@/components/BrandLogo', () => ({ BrandLogo: () => null }));
vi.mock('@/components/ThemeSwitch', () => ({ ThemeSwitch: () => null }));
import { PublicSignupScreen } from '@/routes/PublicSignupScreen';
import { TournamentPublicSignup } from '@/routes/tournament/TournamentPublicSignup';

const signup = { event: { id: 'signup', accountSlug: 'club', eventSlug: 'night', title: 'Club Night', venue: 'Court', startsAt: null, endsAt: null, capacityTeams: 1, details: '', prizes: '', isOpen: true }, registrations: [] };
const projection = { projectionVersion: 2, tournamentId: 'event', title: 'Tournament', venue: '', startsAt: null, timeZone: 'UTC', revision: '1', signupOpen: true, lifecycle: 'setup', divisions: [{ id: 'division', name: 'Open', capacity: 8, confirmed: 0 }], entries: [] };
function signupView() { return render(<MemoryRouter initialEntries={['/signup/club/night']}><Routes><Route path="/signup/:accountSlug/:slug" element={<PublicSignupScreen />} /></Routes></MemoryRouter>); }
function tournamentView() { return render(<MemoryRouter initialEntries={['/t/cup/signup']}><Routes><Route path="/t/:publicSlug/signup" element={<TournamentPublicSignup />} /></Routes></MemoryRouter>); }
async function flush() { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); }
beforeEach(() => { vi.resetAllMocks(); sessionStorage.clear(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('signup audit regressions', () => {
  it.each(['confirmed', 'waitlisted'] as const)('reconciles a solo into the authoritative %s pair', async (status) => {
    vi.useFakeTimers();
    mocks.getPublicSignup.mockResolvedValueOnce(signup).mockResolvedValue({ ...signup, registrations: [{ id: 'solo', playerOne: 'Alex', playerTwo: '', status: 'looking', position: 1 }] });
    mocks.registerPublicTeam.mockResolvedValue({ registrationId: 'solo', status: 'looking', position: 1 });
    signupView(); await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Sign up solo' }));
    fireEvent.change(screen.getByLabelText('Your name'), { target: { value: 'Alex' } });
    fireEvent.change(screen.getByLabelText('WhatsApp number or email'), { target: { value: 'alex@example.invalid' } });
    fireEvent.click(screen.getByRole('button', { name: 'Register me' })); await flush();
    expect(screen.getByRole('heading', { name: 'You’re looking for a partner!' })).toBeInTheDocument();
    mocks.getPublicSignup.mockResolvedValue({ ...signup, registrations: [{ id: 'paired', pairedFromRegistrationIds: ['solo'], playerOne: 'Alex', playerTwo: 'Bea', status, position: 2 }] });
    await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    expect(screen.getByRole('heading', { name: status === 'confirmed' ? 'You’re confirmed!' : 'You’re on the waiting list' })).toBeInTheDocument();
    expect(screen.getAllByText('Alex & Bea').length).toBeGreaterThan(0);
    mocks.getPublicSignup.mockRejectedValue(new Error('Offline'));
    await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    expect(screen.getByRole('heading', { name: status === 'confirmed' ? 'You’re confirmed!' : 'You’re on the waiting list' })).toBeInTheDocument();
  });

  it.each([{ status: 'deleted' }, { status: 'not_found' }, { status: 'applied', result: { admission: 'confirmed' } }])('does not manufacture confirmation for %j', async (reply) => {
    mocks.loadPublicTournament.mockResolvedValue({ projection }); mocks.submitPublicTournamentPair.mockResolvedValue(reply);
    tournamentView(); await flush();
    fireEvent.change(screen.getByLabelText('Player one'), { target: { value: 'Alex' } });
    fireEvent.change(screen.getByLabelText('Player two'), { target: { value: 'Bea' } });
    fireEvent.click(screen.getByRole('button', { name: 'Register our pair' })); await flush();
    expect(screen.queryByText('Your pair is confirmed.')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Player one')).toHaveValue('Alex');
    expect(sessionStorage.getItem('tournament-signup:cup')).toContain('Alex');
  });

  it('refreshes the live Tournament list without overlapping requests or losing typed details', async () => {
    vi.useFakeTimers(); mocks.loadPublicTournament.mockResolvedValue({ projection });
    tournamentView(); await flush();
    fireEvent.change(screen.getByLabelText('Player one'), { target: { value: 'Draft' } });
    let finish: (value: unknown) => void = () => undefined;
    mocks.loadPublicTournament.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); await vi.advanceTimersByTimeAsync(16000); });
    expect(mocks.loadPublicTournament).toHaveBeenCalledTimes(2);
    await act(async () => finish({ projection: { ...projection, revision: '2', signupOpen: false } }));
    expect(screen.getByLabelText('Player one')).toHaveValue('Draft');
    expect(screen.getByText('Registration closed')).toBeInTheDocument();
  });

  it('closes the visible Tournament form when the scheduled start passes', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2099-01-01T00:00:00Z'));
    mocks.loadPublicTournament.mockResolvedValue({ projection: { ...projection, startsAt: '2099-01-01T00:00:03Z' } });
    tournamentView(); await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(screen.getByText('Registration closed')).toBeInTheDocument();
  });

  it('recovers an exact unknown submission after the organiser closes new entries', async () => {
    mocks.loadPublicTournament.mockResolvedValueOnce({ projection }).mockResolvedValueOnce({ projection: { ...projection, revision: '2', signupOpen: false } })
      .mockResolvedValue({ projection: { ...projection, revision: '3', signupOpen: false, entries: [{ id: 'accepted', divisionId: 'division', label: 'Alex & Bea', players: ['Alex', 'Bea'], admission: 'confirmed' }] } });
    mocks.submitPublicTournamentPair.mockRejectedValueOnce(new TournamentPublicError('NETWORK', 'Outcome unknown.'))
      .mockResolvedValueOnce({ status: 'replayed', result: { entryId: 'accepted', admission: 'confirmed' } });
    tournamentView(); await flush();
    fireEvent.change(screen.getByLabelText('Player one'), { target: { value: 'Alex' } });
    fireEvent.change(screen.getByLabelText('Player two'), { target: { value: 'Bea' } });
    fireEvent.click(screen.getByRole('button', { name: 'Register our pair' })); await flush();
    const original = mocks.submitPublicTournamentPair.mock.calls[0];
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(screen.getByText('Registration closed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry registration' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry registration' })); await flush();
    expect(mocks.submitPublicTournamentPair.mock.calls[1]).toEqual(original);
    expect(screen.getByText('Your pair is confirmed.')).toBeInTheDocument();
  });

  it('ignores an old public route response after moving to another tournament', async () => {
    let resolveOld: (value: unknown) => void = () => undefined;
    mocks.loadPublicTournament.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValue({ projection: { ...projection, title: 'Other tournament' } });
    function SwitchTournament() { const navigate = useNavigate(); return <button onClick={() => navigate('/t/other/signup')}>Switch tournament</button>; }
    render(<MemoryRouter initialEntries={['/t/cup/signup']}><SwitchTournament /><Routes><Route path="/t/:publicSlug/signup" element={<TournamentPublicSignup />} /></Routes></MemoryRouter>);
    await flush(); fireEvent.click(screen.getByRole('button', { name: 'Switch tournament' })); await flush();
    expect(screen.getByRole('heading', { name: 'Other tournament' })).toBeInTheDocument();
    await act(async () => resolveOld({ projection }));
    expect(screen.getByRole('heading', { name: 'Other tournament' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Tournament' })).not.toBeInTheDocument();
  });

  it('requires an actual entry and admission before accepting a public receipt', () => {
    expect(() => readTournamentPairReceipt({ status: 'deleted' })).toThrow(/deleted/i);
    expect(() => readTournamentPairReceipt({ status: 'not_found' })).toThrow(/unavailable/i);
    expect(() => readTournamentPairReceipt({ status: 'applied', result: { admission: 'confirmed' } })).toThrow(/could not be confirmed/i);
    expect(readTournamentPairReceipt({ status: 'replayed', result: { entryId: 'entry', admission: 'waiting' } }).result.admission).toBe('waiting');
  });
});
