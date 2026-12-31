import type { Team } from '@/types/domain';

export const MAX_SEED_FILE_BYTES = 256 * 1024;

export type SeedProposal = {
  teamId: string;
  average: number | null;
  issue?: string;
};

function normaliseName(value: string): string {
  return value.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase();
}

/** Parse RFC-style comma-separated records, including quoted multiline fields. */
function parseCsv(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  let closedQuote = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
          closedQuote = true;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === ',') {
      record.push(field);
      field = '';
      closedQuote = false;
    } else if (char === '\r' || char === '\n') {
      record.push(field);
      records.push(record);
      record = [];
      field = '';
      closedQuote = false;
      if (char === '\r' && text[i + 1] === '\n') i += 1;
    } else if (char === '"' && field === '' && !closedQuote) {
      quoted = true;
    } else {
      if (char === '"' || closedQuote) {
        throw new Error('Malformed CSV. Check the quotes around player names.');
      }
      field += char;
    }
  }

  if (quoted) throw new Error('Malformed CSV. A quoted field is missing its closing quote.');
  record.push(field);
  records.push(record);
  return records;
}

/**
 * Propose a descending order using each pair's mean court points.
 * Teams needing coach placement stay in their current slots. Only the other
 * slots are filled by the sorted teams, with existing order preserved on ties.
 * This function never changes the roster, scores or persisted assignments.
 */
export function proposeSeeding(csv: string, orderedTeams: Team[]): SeedProposal[] {
  if (csv.length > MAX_SEED_FILE_BYTES || new TextEncoder().encode(csv).length > MAX_SEED_FILE_BYTES) {
    throw new Error('The averages CSV must be 256 KiB or smaller.');
  }
  if (csv.includes('\0')) throw new Error('Invalid CSV. Select a text CSV file.');

  const records = parseCsv(csv.replace(/^\uFEFF/u, ''))
    .filter((record) => !(record.length === 1 && record[0].trim() === ''));
  const header = records[0]?.map((cell) => cell.trim().toLowerCase());
  if (!header || header.length !== 2 ||
    !header.includes('player_name') || !header.includes('average_court_points')) {
    throw new Error('CSV must contain the columns player_name and average_court_points.');
  }
  if (records.length === 1) throw new Error('The CSV has no player averages.');

  const nameColumn = header.indexOf('player_name');
  const averageColumn = header.indexOf('average_court_points');
  const averages = new Map<string, number[]>();
  for (let i = 1; i < records.length; i += 1) {
    const record = records[i];
    if (record.length !== 2) throw new Error(`CSV row ${i + 1} must have two columns.`);
    const name = normaliseName(record[nameColumn]);
    if (!name) throw new Error(`CSV row ${i + 1} is missing a player name.`);
    const rawAverage = record[averageColumn].trim();
    const average = Number(rawAverage);
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/u.test(rawAverage) || !Number.isFinite(average)) {
      throw new Error(`CSV row ${i + 1} needs a non-negative decimal average.`);
    }
    const entries = averages.get(name) ?? [];
    entries.push(average);
    averages.set(name, entries);
  }

  // A full name must identify one attendee as well as one input row.
  const rosterNameCounts = new Map<string, number>();
  for (const team of orderedTeams) {
    for (const player of team.players) {
      const name = normaliseName(player.name);
      rosterNameCounts.set(name, (rosterNameCounts.get(name) ?? 0) + 1);
    }
  }

  const proposals = orderedTeams.map((team): SeedProposal => {
    const values: number[] = [];
    const issues: string[] = [];
    for (const player of team.players) {
      const name = normaliseName(player.name);
      const label = player.name.replace(/\s+/gu, ' ').trim();
      const entries = averages.get(name);
      if (!name) {
        issues.push('A player name is missing.');
      } else if ((rosterNameCounts.get(name) ?? 0) > 1) {
        issues.push(`Duplicate roster name for ${label}.`);
      } else if (!entries) {
        issues.push(`Missing average for ${label}.`);
      } else if (entries.length !== 1) {
        issues.push(`Duplicate CSV name for ${label}.`);
      } else {
        values.push(entries[0]);
      }
    }
    if (issues.length) return { teamId: team.id, average: null, issue: issues.join(' ') };
    // Half each value first so two large finite inputs cannot overflow.
    return { teamId: team.id, average: values[0] / 2 + values[1] / 2 };
  });

  const ranked = proposals
    .map((proposal, index) => ({ proposal, index }))
    .filter(({ proposal }) => proposal.average !== null)
    .sort((a, b) => (b.proposal.average! - a.proposal.average!) || a.index - b.index);
  if (ranked.length === 0) {
    throw new Error('No teams have averages for both players. Check full player names and duplicates.');
  }
  let next = 0;
  return proposals.map((proposal) => proposal.average === null ? proposal : ranked[next++].proposal);
}
