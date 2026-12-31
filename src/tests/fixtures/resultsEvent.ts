import { DEFAULT_SETTINGS, type EventState, type Team } from '@/types/domain';

function team(id: string, name: string): Team {
  return {
    id, name, createdAt: 1, active: true,
    players: [{ id: `${id}-1`, name: `${name} One` }, { id: `${id}-2`, name: `${name} Two` }],
  };
}

export function completedResultsEvent(): EventState {
  const startedAt = new Date(2026, 11, 28, 19, 0).getTime();
  return {
    id: 'night-28', name: 'Monday KoC', venue: 'Jungle Padel',
    createdAt: new Date(2026, 10, 1).getTime(), status: 'complete', format: 'koc',
    schemaVersion: 1, completionReason: 'scheduled',
    settings: { ...DEFAULT_SETTINGS, qualifierEnabled: false, roundsTotal: 1 },
    courts: [
      { id: 'lower', position: 1, name: 'Court 1', pointValue: 98 },
      { id: 'centre', position: 2, name: 'Centre Court', pointValue: 99 },
    ],
    teams: [team('a', 'Alpha'), team('b', 'Beta'), team('c', 'Charlie'), team('d', 'Delta')],
    rounds: [{
      id: 'round-1', index: 1, startedAt, completedAt: startedAt + 20 * 60_000,
      durationMs: 20 * 60_000, totalPausedMs: 0, tieRuleAtTime: 'operator-decides',
      matches: [
        { id: 'ab', courtId: 'centre', teamAId: 'a', teamBId: 'b', scoreA: 10, scoreB: 5, status: 'completed', resultEntered: true, pointValueAtTime: 7 },
        { id: 'cd', courtId: 'lower', teamAId: 'c', teamBId: 'd', scoreA: 2, scoreB: 8, status: 'completed', resultEntered: true, pointValueAtTime: 4 },
      ],
    }],
  };
}

/** Independent CSV reader for assertions, including quoted record separators. */
export function readResultsCsv(text: string): Array<Record<string, string>> {
  const records: string[][] = [];
  let row: string[] = [];
  let value = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') { value += '"'; index += 1; }
      else if (character === '"') quoted = false;
      else value += character;
    } else if (character === '"') quoted = true;
    else if (character === ',') { row.push(value); value = ''; }
    else if (character === '\r' || character === '\n') {
      row.push(value); records.push(row); row = []; value = '';
      if (character === '\r' && text[index + 1] === '\n') index += 1;
    } else value += character;
  }
  if (row.length || value) { row.push(value); records.push(row); }
  const headers = records.shift() ?? [];
  return records.map((record) => Object.fromEntries(headers.map((header, index) => [header, record[index]])));
}
