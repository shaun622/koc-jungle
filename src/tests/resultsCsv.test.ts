import { describe, expect, it } from 'vitest';
import { leaderboard } from '@/store/selectors';
import { canExportResults, resultsCsvFilename, resultsEventDate, toResultsCsv } from '@/utils/resultsCsv';
import { completedResultsEvent, readResultsCsv } from './fixtures/resultsEvent';

describe('KoC results CSV', () => {
  it('uses the agreed v1 columns and current visible ranking with corrected totals', () => {
    const event = completedResultsEvent();
    event.teams[3].pointsOverride = 12;
    const before = JSON.stringify(event);
    const csv = toResultsCsv(event);
    expect(csv.split('\r\n')[0]).toBe('schema_version,event_id,event_date,event_name,venue,team_id,rank,team_name,player_1,player_2,court_points,played,wins,losses,draws,games_for,games_against,game_difference,qualifier_score,status');
    const rows = readResultsCsv(csv);
    expect(rows.map((row) => row.team_id)).toEqual(leaderboard(event).map((row) => row.teamId));
    expect(rows.map((row) => row.rank)).toEqual(['1', '2', '3', '4']);
    expect(rows[0]).toMatchObject({ team_id: 'd', court_points: '12', played: '1', wins: '1', losses: '0', draws: '0', games_for: '8', games_against: '2', game_difference: '6', status: 'ranked' });
    expect(rows.find((row) => row.team_id === 'a')?.court_points).toBe('7');
    expect(JSON.stringify(event)).toBe(before);
  });

  it('uses local first-round play date, independent of creation and export dates', () => {
    const event = completedResultsEvent();
    expect(resultsEventDate(event)).toBe('2026-12-28');
    expect(readResultsCsv(toResultsCsv(event))[0]).toMatchObject({ event_date: '2026-12-28', event_id: 'night-28', schema_version: '1' });
    const localTimestamp = new Date(2026, 11, 29, 0, 10).getTime();
    event.rounds[0].startedAt = localTimestamp;
    expect(resultsEventDate(event)).toBe('2026-12-29');
  });

  it('falls back to first-round completion when the timer was never started', () => {
    const event = completedResultsEvent();
    delete event.rounds[0].startedAt;
    event.rounds[0].completedAt = new Date(2026, 11, 30, 1).getTime();
    expect(readResultsCsv(toResultsCsv(event))[0].event_date).toBe('2026-12-30');
  });

  it('dates the first official result, skipping excluded and unentered rounds', () => {
    const event = completedResultsEvent();
    const official = event.rounds[0];
    event.rounds = [
      { ...official, id: 'excluded', index: 1, startedAt: new Date(2026, 11, 20).getTime(), completedAt: undefined, excludedReason: 'ended-early' },
      { ...official, id: 'unentered', index: 2, startedAt: new Date(2026, 11, 21).getTime(), matches: official.matches.map((match) => ({ ...match, scoreA: 0, scoreB: 0, resultEntered: false })) },
      { ...official, index: 3 },
    ];
    expect(resultsEventDate(event)).toBe('2026-12-28');
    expect(readResultsCsv(toResultsCsv(event)).find((row) => row.team_id === 'a')).toMatchObject({ played: '1', court_points: '7' });
  });

  it('retains all teams, appends withdrawals without ranks and marks unused pairs unplayed', () => {
    const event = completedResultsEvent();
    event.teams[2].active = false;
    event.teams.push({ ...event.teams[0], id: 'new', name: 'Newcomers', pointsOverride: 0 });
    const rows = readResultsCsv(toResultsCsv(event));
    const activeIds = leaderboard(event).filter((row) => event.teams.find((team) => team.id === row.teamId)?.active).map((row) => row.teamId);
    expect(rows.slice(0, -1).map((row) => row.team_id)).toEqual(activeIds);
    expect(rows.at(-1)).toMatchObject({ team_id: 'c', rank: '', status: 'withdrawn', played: '1' });
    expect(rows.find((row) => row.team_id === 'new')).toMatchObject({ status: 'unplayed', court_points: '0', played: '0', rank: String(activeIds.indexOf('new') + 1) });
  });

  it('includes both names, custom labels, Unicode, quotes and embedded newlines', () => {
    const event = completedResultsEvent();
    event.name = 'KoC, "Monday"\r\nFinal';
    event.venue = 'Sanur, Bali';
    event.teams[0].name = '"Smash", crew\n🎾';
    event.teams[0].players[0].name = 'André';
    event.teams[0].players[1].name = '林';
    delete event.teams[1].name;
    const rows = readResultsCsv(toResultsCsv(event));
    expect(rows.find((row) => row.team_id === 'a')).toMatchObject({ event_name: event.name, venue: event.venue, team_name: event.teams[0].name, player_1: 'André', player_2: '林' });
    expect(rows.find((row) => row.team_id === 'b')?.team_name).toBe('Beta One & Beta Two');
    expect(rows.every((row) => Object.values(row).every((value) => value !== undefined))).toBe(true);
  });

  it.each(['=SUM(A1)', '+1+2', '-2+3', '@SUM(A1)', '  =cmd', '\tcommand', '\rcommand', '\ncommand'])('escapes spreadsheet text %j while retaining numeric game differences', (name) => {
    const event = completedResultsEvent();
    event.teams[0].players[0].name = name;
    const rows = readResultsCsv(toResultsCsv(event));
    expect(rows.find((row) => row.team_id === 'a')?.player_1).toBe(`'${name}`);
    expect(rows.find((row) => row.team_id === 'b')?.game_difference).toBe('-5');
  });

  it('ignores uncompleted rounds and separates qualifier scores from court points', () => {
    const event = completedResultsEvent();
    event.qualifier = { durationMs: 1, totalPausedMs: 0, shuffleSeed: 1, completedAt: 1, matches: [{ ...event.rounds[0].matches[0], scoreA: 13, scoreB: 3 }] };
    event.rounds.push({ ...event.rounds[0], id: 'unfinished', index: 2, completedAt: undefined, matches: [{ ...event.rounds[0].matches[0], scoreA: 100, scoreB: 0 }] });
    expect(readResultsCsv(toResultsCsv(event)).find((row) => row.team_id === 'a')).toMatchObject({ court_points: '7', qualifier_score: '13', played: '1', games_for: '10' });
    delete event.qualifier;
    expect(readResultsCsv(toResultsCsv(event))[0].qualifier_score).toBe('');
  });

  it('exports only official results after early finish and preserves historical tie policy', () => {
    const event = completedResultsEvent();
    event.completionReason = 'early';
    event.settings.tieRule = 'replay';
    event.rounds[0].tieRuleAtTime = 'team-a-wins';
    event.rounds[0].matches[0].scoreA = 5;
    event.rounds[0].matches[0].scoreB = 5;
    event.rounds.push({ ...event.rounds[0], id: 'excluded', index: 2, completedAt: undefined, excludedReason: 'ended-early', matches: event.rounds[0].matches.map((match) => ({ ...match, scoreA: 100, scoreB: 0 })) });
    expect(readResultsCsv(toResultsCsv(event)).find((row) => row.team_id === 'a')).toMatchObject({ played: '1', wins: '1', draws: '0', court_points: '7', games_for: '5', games_against: '5' });
  });

  it('requires an entered official result and supports explicitly confirmed zero scores', () => {
    const event = completedResultsEvent();
    event.rounds[0].matches.forEach((match) => { match.scoreA = 0; match.scoreB = 0; match.resultEntered = false; });
    event.teams[0].pointsOverride = 50;
    expect(canExportResults(event)).toBe(false);
    expect(() => toResultsCsv(event)).toThrow('no completed results');
    event.rounds[0].matches[0].resultEntered = true;
    event.rounds[0].tieRuleAtTime = 'team-a-wins';
    expect(canExportResults(event)).toBe(true);
    const rows = readResultsCsv(toResultsCsv(event));
    expect(rows.find((row) => row.team_id === 'a')).toMatchObject({ played: '1', status: 'ranked', wins: '1', court_points: '50' });
    expect(rows.find((row) => row.team_id === 'c')).toMatchObject({ played: '0', status: 'unplayed' });
  });

  it('does not count excluded rounds even if they contain scores and completion metadata', () => {
    const event = completedResultsEvent();
    event.rounds[0].excludedReason = 'ended-early';
    expect(canExportResults(event)).toBe(false);
    expect(() => toResultsCsv(event)).toThrow('no completed results');
    expect(() => resultsEventDate(event)).toThrow('date of play');
  });

  it('does not expose signup identity or player photos', () => {
    const event = completedResultsEvent();
    event.teams[0].signupPairKey = 'private-pair-key';
    event.teams[0].signupRegistrationId = 'private-registration-id';
    event.teams[0].players[0].avatar = { photoDataUrl: 'data:image/png;base64,private-photo' };
    const csv = toResultsCsv(event);
    expect(csv).not.toContain('private-pair-key');
    expect(csv).not.toContain('private-registration-id');
    expect(csv).not.toContain('private-photo');
  });

  it('supports legacy KoC snapshots and repeated exports with unchanged identities', () => {
    const event = completedResultsEvent();
    delete event.format;
    expect(toResultsCsv(event)).toBe(toResultsCsv(event));
    expect(readResultsCsv(toResultsCsv(event)).map((row) => [row.event_id, row.team_id])).toEqual(leaderboard(event).map((row) => [event.id, row.teamId]));
  });

  it('rejects live, empty and other-format events', () => {
    const event = completedResultsEvent();
    event.status = 'round-in-progress';
    expect(canExportResults(event)).toBe(false);
    expect(() => toResultsCsv(event)).toThrow('Finish');
    event.status = 'complete';
    event.format = 'bracket';
    expect(canExportResults(event)).toBe(false);
    expect(() => toResultsCsv(event)).toThrow('King of the Court');
    event.format = 'koc';
    event.rounds = [];
    expect(canExportResults(event)).toBe(false);
    expect(() => toResultsCsv(event)).toThrow('no completed results');
  });

  it('uses round completion metadata and rejects invalid dates or numeric totals', () => {
    const event = completedResultsEvent();
    event.rounds[0].matches.forEach((match) => { match.status = 'in-progress'; });
    expect(readResultsCsv(toResultsCsv(event))[0].court_points).toBe('7');
    event.rounds[0].startedAt = Number.NaN;
    expect(() => toResultsCsv(event)).toThrow('date of play');
    delete event.rounds[0].startedAt;
    event.teams[0].pointsOverride = Number.POSITIVE_INFINITY;
    expect(() => toResultsCsv(event)).toThrow('invalid number');
  });

  it('creates a safe bounded filename using the date of play', () => {
    const event = completedResultsEvent();
    event.name = '../Monday: KoC? 🎾';
    expect(resultsCsvFilename(event)).toBe('Monday-KoC-2026-12-28-results.csv');
    event.name = '🎾';
    expect(resultsCsvFilename(event)).toBe('koc-2026-12-28-results.csv');
  });
});
