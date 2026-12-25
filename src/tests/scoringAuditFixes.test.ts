import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useEventStore } from '@/store/eventStore';
import { computeStandings, hasCompletedResults } from '@/logic/scoring';
import { canResumeExcludedRound, isMatchResultEntered, KOC_RANKING_ORDER } from '@/logic/kocRules';
import { computeRemaining } from '@/hooks/useTimer';
import { FORMAT_RULES } from '@/content/formatRules';
import type { EventState } from '@/types/domain';
import { parseEventState } from '@/utils/eventSchema';

const store = () => useEventStore.getState();
const event = () => store().event!;

function setup() {
  store().createEvent('Scoring regression', 'koc');
  store().setCourts([1, 2].map((position) => ({ id: `c${position}`, position, name: `Court ${position}`, pointValue: 5 })));
  store().addTeams(['A', 'B', 'C', 'D'].map((name) => ({ name, player1: `${name}1`, player2: `${name}2` })));
  store().updateSettings({ roundsTotal: 3 });
}

function start(tieRule: EventState['settings']['tieRule'] = 'operator-decides') {
  setup();
  store().updateSettings({ tieRule });
  store().skipQualifierToSeeding();
  store().lockSeedingAndStartRound1();
}

beforeEach(() => { useEventStore.setState({ event: null, lastError: null }); });

describe('KoC roster and policy boundaries', () => {
  it.each(['qualifier', 'seeding', 'round-in-progress', 'between-rounds', 'complete'] as const)('protects membership in %s and keeps name substitutions available', (status) => {
    setup();
    useEventStore.setState({ event: { ...event(), status } });
    const previous = event();
    const teamId = previous.teams[0].id;
    store().removeTeam(teamId);
    expect(event()).toBe(previous);
    expect(store().lastError).toMatch(/roster is locked/i);
    store().addTeam({ player1: 'Replacement A', player2: 'Replacement B' });
    expect(event()).toBe(previous);
    store().addCourt();
    expect(event()).toBe(previous);
    store().removeCourt(previous.courts[0].id);
    expect(event()).toBe(previous);
    store().updateTeam(teamId, { player1: 'Substitute' });
    expect(event().teams[0].players[0].name).toBe('Substitute');
    expect(event().teams[0].id).toBe(teamId);
  });

  it('reports an old qualifier-roster mismatch without throwing or changing scores', () => {
    setup(); store().startQualifier();
    for (const match of event().qualifier!.matches) store().setQualifierScore(match.id, 9, 7);
    const before = event();
    useEventStore.setState({ event: { ...before, teams: before.teams.map((team, index) => index === 0 ? { ...team, active: false } : team) } });
    expect(() => store().confirmQualifierResults()).not.toThrow();
    expect(store().lastError).toMatch(/roster no longer matches/i);
    expect(event().qualifier).toEqual(before.qualifier);
    expect(event().status).toBe('qualifier');
  });

  it('locks the tie rule and snapshots each completed round', () => {
    start('team-a-wins');
    for (const match of event().rounds[0].matches) store().setMatchScore(match.id, 5, 5);
    store().endRound();
    const standings = computeStandings(event());
    expect(event().rounds[0].tieRuleAtTime).toBe('team-a-wins');
    store().updateSettings({ tieRule: 'operator-decides' });
    expect(store().lastError).toMatch(/tie rule is locked/i);
    expect(computeStandings(event())).toEqual(standings);
    // Even a later trusted configuration snapshot cannot reinterpret this round.
    expect(computeStandings({ ...event(), settings: { ...event().settings, tieRule: 'operator-decides' } })).toEqual(standings);
  });

  it('retires Split points and preserves old completed results during an explicit legacy transition', () => {
    setup();
    store().updateSettings({ tieRule: 'split-points' });
    expect(event().settings.tieRule).toBe('operator-decides');
    expect(store().lastError).toMatch(/Split points is unavailable/i);
    store().skipQualifierToSeeding(); store().lockSeedingAndStartRound1();
    for (const match of event().rounds[0].matches) store().setMatchScore(match.id, 5, 3);
    store().endRound();
    const old = { ...event(), settings: { ...event().settings, tieRule: 'split-points' as const }, rounds: event().rounds.map((round) => ({ ...round, tieRuleAtTime: undefined })) };
    useEventStore.setState({ event: old });
    const standings = computeStandings(old);
    store().updateSettings({ tieRule: 'operator-decides' });
    expect(event().settings.tieRule).toBe('operator-decides');
    expect(event().rounds[0].tieRuleAtTime).toBe('split-points');
    expect(computeStandings(event())).toEqual(standings);
  });
});

describe('KoC official result gates', () => {
  it.each(['operator-decides', 'team-a-wins', 'replay'] as const)('never awards an unentered zero score under %s', (rule) => {
    start(rule);
    const [first, second] = event().rounds[0].matches;
    store().setMatchScore(first.id, 5, 3);
    store().endRound();
    expect(event().status).toBe('round-in-progress');
    expect(store().lastError).toMatch(/every court result/i);
    expect(computeStandings(event()).every((row) => row.total === 0)).toBe(true);
    expect(isMatchResultEntered(second)).toBe(false);
  });

  it('distinguishes an explicitly confirmed played 0–0 from an untouched match', () => {
    start('team-a-wins');
    for (const match of event().rounds[0].matches) store().setMatchScore(match.id, 0, 0);
    store().endRound();
    expect(event().status).toBe('between-rounds');
    expect(event().rounds[0].matches.every((match) => match.resultEntered && match.status === 'completed')).toBe(true);
    expect(hasCompletedResults(event())).toBe(true);
    expect(computeStandings(event()).filter((row) => row.wins === 1)).toHaveLength(2);
  });

  it('rejects invalid numeric scores without corrupting the event', () => {
    start(); const before = event(); const id = before.rounds[0].matches[0].id;
    for (const score of [NaN, Infinity, -1, 1.2]) {
      store().setMatchScore(id, score, 1);
      expect(event()).toBe(before);
    }
  });

  it('ends an empty event without official results and retains the excluded round', () => {
    start(); store().finishEventNow();
    expect(event().status).toBe('complete');
    expect(event().completionReason).toBe('no-results');
    expect(event().rounds[0].excludedReason).toBe('ended-early');
    expect(hasCompletedResults(event())).toBe(false);
    expect(computeStandings(event()).every((row) => row.wins === 0 && row.total === 0)).toBe(true);
  });

  it('excludes the whole unfinished round while retaining its partial scores for recovery', () => {
    start('team-a-wins');
    for (const match of event().rounds[0].matches) store().setMatchScore(match.id, 5, 3);
    store().endRound(); store().startNextRound();
    const before = computeStandings(event());
    const current = event().rounds[1];
    store().setMatchScore(current.matches[0].id, 8, 2);
    store().finishEventNow();
    expect(event().completionReason).toBe('early');
    expect(event().rounds[1].excludedReason).toBe('ended-early');
    expect(event().rounds[1].matches[0].scoreA).toBe(8);
    expect(event().rounds[1].completedAt).toBeUndefined();
    expect(computeStandings(event())).toEqual(before);
  });

  it('uses the tested game-difference ranking rule in the guide', () => {
    expect(FORMAT_RULES.koc.scoring).toContain(KOC_RANKING_ORDER);
    expect(KOC_RANKING_ORDER).toBe('Points, then game difference, games won, qualifier score and team name.');
  });

  it('round-trips entry confirmation, historical policy and excluded scores through the schema reader', () => {
    start('team-a-wins');
    for (const match of event().rounds[0].matches) store().setMatchScore(match.id, 5, 3);
    store().endRound(); store().startNextRound(); store().finishEventNow();
    const snapshot = event();
    expect(parseEventState(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
    const malformed = structuredClone(snapshot) as unknown as { rounds: Array<{ matches: Array<{ resultEntered: unknown }> }> };
    malformed.rounds[0].matches[0].resultEntered = 'false';
    expect(() => parseEventState(malformed)).toThrow(/resultEntered must be a boolean/);
  });

  it('can resume the original excluded empty round without manufacturing results', () => {
    start();
    const matches = event().rounds[0].matches;
    store().finishEventNow();
    expect(canResumeExcludedRound(event())).toBe(true);
    store().resumeExcludedRound();
    expect(event().status).toBe('round-in-progress');
    expect(event().completionReason).toBeUndefined();
    expect(event().rounds[0].excludedReason).toBeUndefined();
    expect(event().rounds[0].matches).toEqual(matches);
    expect(hasCompletedResults(event())).toBe(false);
  });

  it('resumes saved partial scores with its clock paused and preserves earlier official results', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    try {
      start();
      for (const match of event().rounds[0].matches) store().setMatchScore(match.id, 5, 3);
      store().endRound(); store().startNextRound(); store().startRoundTimer();
      const matchId = event().rounds[1].matches[0].id;
      store().setMatchScore(matchId, 8, 2);
      const standings = computeStandings(event());
      now.mockReturnValue(11_000);
      store().finishEventNow();
      expect(event().rounds[1].pausedAt).toBe(11_000);
      const remaining = computeRemaining(event().rounds[1], 11_000);
      now.mockReturnValue(50_000);
      expect(canResumeExcludedRound(event())).toBe(true);
      store().resumeExcludedRound();
      expect(event().rounds[1].matches[0].scoreA).toBe(8);
      expect(event().rounds[1].pausedAt).toBe(11_000);
      expect(computeRemaining(event().rounds[1], 50_000)).toBe(remaining);
      expect(computeStandings(event())).toEqual(standings);
      store().startRoundTimer();
      expect(computeRemaining(event().rounds[1], 50_000)).toBe(remaining);
    } finally { now.mockRestore(); }
  });

  it('rejects resume when later play or roster membership changed', () => {
    start(); store().finishEventNow();
    const original = event();
    const later = { ...original, rounds: [...original.rounds, { ...original.rounds[0], id: 'later-round', index: 2, completedAt: 20_000, excludedReason: undefined }] };
    expect(canResumeExcludedRound(later)).toBe(false);
    useEventStore.setState({ event: later });
    store().resumeExcludedRound();
    expect(event()).toBe(later);
    expect(store().lastError).toMatch(/cannot be resumed safely/i);
    expect(canResumeExcludedRound({ ...original, format: 'americano' })).toBe(false);
    const changed = { ...original, teams: original.teams.map((team, index) => index === 0 ? { ...team, active: false } : team) };
    expect(canResumeExcludedRound(changed)).toBe(false);
    expect(canResumeExcludedRound({ ...original, completionReason: 'scheduled' })).toBe(false);
  });
});
