import type { EventState } from '@/types/domain';
import { leaderboard, teamLabelShort } from '@/store/selectors';
import { hasCompletedResults } from '@/logic/scoring';
import { isKocEvent, isMatchResultEntered } from '@/logic/kocRules';

export const RESULTS_CSV_HEADERS = [
  'schema_version', 'event_id', 'event_date', 'event_name', 'venue', 'team_id',
  'rank', 'team_name', 'player_1', 'player_2', 'court_points', 'played',
  'wins', 'losses', 'draws', 'games_for', 'games_against', 'game_difference',
  'qualifier_score', 'status',
] as const;

/** Calendar date on the operator's device when the first main round was played. */
export function resultsEventDate(event: EventState): string {
  const first = event.rounds.find((round) => Boolean(round.completedAt)
    && !round.excludedReason && round.matches.some(isMatchResultEntered));
  const timestamp = first?.startedAt ?? first?.completedAt;
  if (timestamp === undefined || !Number.isFinite(timestamp)) {
    throw new Error('The results do not have a valid date of play.');
  }
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    throw new Error('The results do not have a valid date of play.');
  }
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function canExportResults(event: EventState): boolean {
  return event.status === 'complete' && isKocEvent(event) && hasCompletedResults(event);
}

function csvCell(value: string | number): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('The results contain an invalid number.');
    return String(value);
  }
  // Quotes alone do not prevent spreadsheet formulas from being evaluated.
  const safe = /^(?:\s*[=+\-@]|[\t\r\n])/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

/** Read-only results snapshot. Court points retain any operator corrections. */
export function toResultsCsv(event: EventState): string {
  if (event.status !== 'complete') throw new Error('Finish the event before exporting results.');
  if (!isKocEvent(event)) {
    throw new Error('CSV results are available for King of the Court events.');
  }
  if (!canExportResults(event)) throw new Error('There are no completed results to export.');
  const date = resultsEventDate(event);
  const standings = leaderboard(event);
  const teams = new Map(event.teams.map((team) => [team.id, team]));
  const active = standings.filter((row) => teams.get(row.teamId)?.active);
  const withdrawn = standings.filter((row) => !teams.get(row.teamId)?.active);
  const lines = [RESULTS_CSV_HEADERS.join(',')];
  for (const [index, row] of [...active, ...withdrawn].entries()) {
    const team = teams.get(row.teamId)!;
    const values = [
      1, event.id, date, event.name, event.venue ?? '', team.id,
      team.active ? index + 1 : '', teamLabelShort(team),
      team.players[0].name, team.players[1].name, row.total, row.matchesPlayed,
      row.wins, row.losses, row.ties, row.gamesFor, row.gamesAgainst,
      row.gamesFor - row.gamesAgainst, event.qualifier ? row.qualifierScore : '',
      team.active ? row.matchesPlayed > 0 ? 'ranked' : 'unplayed' : 'withdrawn',
    ];
    lines.push(values.map(csvCell).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

export function resultsCsvFilename(event: EventState): string {
  const label = event.name.normalize('NFKD').replace(/[^a-z0-9_-]+/gi, '-')
    .replace(/^-+|-+$/g, '').slice(0, 64) || 'koc';
  return `${label}-${resultsEventDate(event)}-results.csv`;
}
