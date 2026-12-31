import { describe, expect, it } from 'vitest';
import { MAX_SEED_FILE_BYTES, proposeSeeding } from '@/logic/seedImport';
import type { Team } from '@/types/domain';

function team(id: string, first: string, second: string): Team {
  return {
    id,
    name: id,
    players: [{ id: `${id}-1`, name: first }, { id: `${id}-2`, name: second }],
    createdAt: 0,
    active: true,
  };
}

function csv(...rows: string[]): string {
  return ['player_name,average_court_points', ...rows].join('\r\n');
}

describe('proposeSeeding', () => {
  it('sorts pairs by the arithmetic mean independently of input row order, including zero', () => {
    const teams = [team('low', 'Alex Lee', 'Bo Kim'), team('high', 'Casey Ray', 'Drew Fox')];
    expect(proposeSeeding(csv('Drew Fox,4.5', 'Bo Kim,0', 'Casey Ray,7.5', 'Alex Lee,2.5'), teams))
      .toEqual([{ teamId: 'high', average: 6 }, { teamId: 'low', average: 1.25 }]);
  });

  it('preserves existing team order on tied averages', () => {
    const teams = [team('b', 'B1', 'B2'), team('a', 'A1', 'A2'), team('c', 'C1', 'C2')];
    expect(proposeSeeding(csv('A1,2', 'A2,4', 'C1,0', 'C2,6', 'B1,3', 'B2,3'), teams)
      .map((proposal) => proposal.teamId)).toEqual(['b', 'a', 'c']);
  });

  it('accepts decimal fractions with an omitted leading or trailing zero', () => {
    expect(proposeSeeding(csv('A,.5', 'B,1.'), [team('t', 'A', 'B')]))
      .toEqual([{ teamId: 't', average: 0.75 }]);
  });

  it('keeps unmatched teams in their original slots while sorting the matched teams', () => {
    const teams = [
      team('low', 'Low One', 'Low Two'),
      team('new', 'New One', 'New Two'),
      team('high', 'High One', 'High Two'),
      team('partial', 'Known One', 'Unknown Two'),
    ];
    const proposals = proposeSeeding(csv('Low One,1', 'Low Two,1', 'High One,8', 'High Two,10', 'Known One,5'), teams);
    expect(proposals.map((proposal) => proposal.teamId)).toEqual(['high', 'new', 'low', 'partial']);
    expect(proposals[1]).toEqual({ teamId: 'new', average: null,
      issue: 'Missing average for New One. Missing average for New Two.' });
    expect(proposals[3]).toEqual({ teamId: 'partial', average: null, issue: 'Missing average for Unknown Two.' });
  });

  it('normalises full names for case, whitespace and Unicode while retaining accents', () => {
    const teams = [team('t', '  JOSÉ   LEE ', 'Ａｌｅｘ　Ｋｉｍ')];
    expect(proposeSeeding(csv('Jose\u0301 Lee,5', 'alex kim,7'), teams))
      .toEqual([{ teamId: 't', average: 6 }]);
    expect(() => proposeSeeding(csv('Jose Lee,5', 'alex kim,7'), teams)).toThrow(/No teams/);
  });

  it('accepts a BOM, reordered headers, quoted commas, escaped quotes and quoted newlines', () => {
    const teams = [team('t', 'Lee, Alex "Ace"', 'Bo Kim')];
    const input = '\uFEFFaverage_court_points,player_name\r\n3.5,"Lee, Alex ""Ace"""\r\n0,"Bo\nKim"\r\n';
    expect(proposeSeeding(input, teams)).toEqual([{ teamId: 't', average: 1.75 }]);
  });

  it.each(['\n', '\r', '\r\n'])('accepts %j record endings and blank lines', (newline) => {
    const input = ['player_name,average_court_points', '', 'A,0', ' ', 'B,2', ''].join(newline);
    expect(proposeSeeding(input, [team('t', 'A', 'B')])).toEqual([{ teamId: 't', average: 1 }]);
  });

  it('flags duplicate CSV names, including equal values and normalised duplicates', () => {
    const teams = [team('ambiguous', 'Alex Lee', 'Bo Kim'), team('known', 'Casey Ray', 'Drew Fox')];
    const proposals = proposeSeeding(csv('Alex Lee,4', ' ALEX   LEE ,4', 'Bo Kim,5', 'Casey Ray,8', 'Drew Fox,9'), teams);
    expect(proposals[0]).toEqual({ teamId: 'ambiguous', average: null, issue: 'Duplicate CSV name for Alex Lee.' });
    expect(proposals[1]).toEqual({ teamId: 'known', average: 8.5 });
  });

  it('flags every team affected by a duplicated roster name', () => {
    const teams = [team('one', 'Alex Lee', 'Bo Kim'), team('two', ' ALEX LEE ', 'Casey Ray'), team('known', 'Drew Fox', 'Em Lee')];
    const proposals = proposeSeeding(csv('Alex Lee,8', 'Bo Kim,7', 'Casey Ray,6', 'Drew Fox,5', 'Em Lee,4'), teams);
    expect(proposals.map((proposal) => proposal.teamId)).toEqual(['one', 'two', 'known']);
    expect(proposals[0].issue).toMatch(/Duplicate roster name/);
    expect(proposals[1].issue).toMatch(/Duplicate roster name/);
    expect(proposals[0].average).toBeNull();
    expect(proposals[1].average).toBeNull();
  });

  it('flags a missing roster player name and same-name partners without inventing matches', () => {
    const teams = [team('empty', '', 'Bo'), team('same', 'Alex', 'Alex'), team('known', 'C', 'D')];
    const proposals = proposeSeeding(csv('Alex,4', 'Bo,5', 'C,2', 'D,3'), teams);
    expect(proposals[0].issue).toBe('A player name is missing.');
    expect(proposals[1].issue).toMatch(/Duplicate roster name/);
    expect(proposals[0].average).toBeNull();
    expect(proposals[1].average).toBeNull();
  });

  it('ignores absent attendees and their duplicate rows', () => {
    const teams = [team('t', 'A', 'B')];
    expect(proposeSeeding(csv('Absent,1', 'Absent,2', 'A,3', 'B,5'), teams))
      .toEqual([{ teamId: 't', average: 4 }]);
  });

  it('keeps all input records untouched and includes every team exactly once', () => {
    const teams = [team('a', 'A', 'B'), team('b', 'C', 'D'), team('c', 'E', 'F')];
    teams[0].pointsOverride = 42;
    const before = structuredClone(teams);
    teams.forEach((entry) => { entry.players.forEach(Object.freeze); Object.freeze(entry.players); Object.freeze(entry); });
    Object.freeze(teams);
    const proposals = proposeSeeding(csv('A,0', 'B,0', 'C,9', 'D,7'), teams);
    expect(teams).toEqual(before);
    expect(proposals.map((proposal) => proposal.teamId).sort()).toEqual(['a', 'b', 'c']);
    expect(proposals[0]).toEqual({ teamId: 'b', average: 8 });
  });

  it.each([
    ['', /columns/],
    ['name,average\nA,3', /columns/],
    ['player_name,player_name\nA,3', /columns/],
    ['player_name,average_court_points,extra\nA,3,x', /columns/],
    ['player_name,average_court_points', /no player averages/],
    [csv('A'), /two columns/],
    [csv('A,2,3'), /two columns/],
    [csv(',3'), /missing a player name/],
    [csv('"A,3'), /closing quote/],
    [csv('A"B,3'), /Malformed CSV/],
    [csv('"A"oops,3'), /Malformed CSV/],
    [csv('A,3\0'), /text CSV/],
  ])('rejects invalid CSV structure %j', (input, message) => {
    expect(() => proposeSeeding(input, [team('t', 'A', 'B')])).toThrow(message);
  });

  it.each(['', '-1', '-0', '+2', 'NaN', 'Infinity', '1e3', '0x10', '1,5', '2x', '1.2.3', '9'.repeat(310)])(
    'rejects an invalid numeric average %j even for an absent attendee', (value) => {
      expect(() => proposeSeeding(csv('A,2', 'B,3', `Absent,"${value}"`), [team('t', 'A', 'B')]))
        .toThrow(/non-negative decimal/);
    },
  );

  it('rejects files without a fully matched pair and never guesses a nickname', () => {
    const teams = [team('t', 'Alexander Lee', 'Bo Kim')];
    expect(() => proposeSeeding(csv('Alex Lee,9', 'Bo Kim,8'), teams)).toThrow(/No teams/);
    expect(() => proposeSeeding(csv('Alexander Lee,9', 'Bo Kim,8'), [])).toThrow(/No teams/);
    expect(() => proposeSeeding(csv('Alexander Lee,9', 'Alexander Lee,9', 'Bo Kim,8'), teams)).toThrow(/duplicates/);
  });

  it('rejects oversized inputs using UTF-8 byte size, including multibyte names', () => {
    expect(MAX_SEED_FILE_BYTES).toBe(256 * 1024);
    expect(() => proposeSeeding('x'.repeat(MAX_SEED_FILE_BYTES + 1), [])).toThrow(/256 KiB/);
    const multibyte = csv(`${'é'.repeat(MAX_SEED_FILE_BYTES / 2)},1`);
    expect(multibyte.length).toBeLessThan(MAX_SEED_FILE_BYTES);
    expect(() => proposeSeeding(multibyte, [])).toThrow(/256 KiB/);
  });

  it('keeps the average finite for large finite inputs', () => {
    const value = '1' + '0'.repeat(308);
    const proposals = proposeSeeding(csv(`A,${value}`, `B,${value}`), [team('t', 'A', 'B')]);
    expect(proposals[0].average).toBe(1e308);
  });
});
