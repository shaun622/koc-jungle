import type { EventState } from '@/types/domain';
import { hasCompletedResults } from './scoring';
import { leaderboard, teamLabelShort, teamPlayersLabel } from '@/store/selectors';

export function finalResults(event: EventState) {
  if (event.status !== 'complete' || !hasCompletedResults(event)) return [];
  const teams = new Map(event.teams.filter(team => team.active).map(team => [team.id, team]));
  return leaderboard(event).flatMap(standing => {
    const team = teams.get(standing.teamId);
    if (!team) return [];
    const diff = standing.gamesFor - standing.gamesAgainst;
    return [{
      ...standing,
      label: teamLabelShort(team),
      players: teamPlayersLabel(team),
      difference: diff > 0 ? '+' + diff : String(diff),
    }];
  }).map((row, index) => ({ ...row, place: index + 1 }));
}

export type FinalRow = ReturnType<typeof finalResults>[number];
