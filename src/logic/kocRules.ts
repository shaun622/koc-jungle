import type { EventState, Match, TieRule } from '@/types/domain';
import { validateAssignments } from '@/logic/validation';

export const KOC_RANKING_ORDER = 'Points, then game difference, games won, qualifier score and team name.';

export const SUPPORTED_TIE_RULES = ['operator-decides', 'team-a-wins', 'replay'] as const;

export const TIE_RULE_LABELS: Record<TieRule, string> = {
  'operator-decides': 'Operator nominates winner',
  'team-a-wins': 'Team A wins',
  replay: 'Replay match',
  'split-points': 'Legacy split points — choose operator decisions',
};

export function isKocEvent(event: EventState): boolean {
  return (event.format ?? 'koc') === 'koc';
}

export function isKocRosterLocked(event: EventState): boolean {
  return isKocEvent(event) && event.status !== 'setup';
}

export function isKocTieRuleLocked(event: EventState): boolean {
  return isKocEvent(event) && (event.rounds.length > 0 || event.status === 'complete');
}

/** Old non-zero scores and explicit nominations retain their meaning. An
 * untouched zero score requires an explicit result-entry action. */
export function isMatchResultEntered(match: Match): boolean {
  if (match.resultEntered !== undefined) return match.resultEntered;
  return match.scoreA > 0 || match.scoreB > 0
    || match.tieBreakWinnerId === match.teamAId || match.tieBreakWinnerId === match.teamBId;
}

export function isSupportedTieRule(rule: TieRule): boolean {
  return SUPPORTED_TIE_RULES.some((supported) => supported === rule);
}

/** Resuming is limited to the original last round. Later play or an invalid
 * roster must be reviewed instead of silently replacing official results. */
export function canResumeExcludedRound(event: EventState): boolean {
  if (!isKocEvent(event) || event.status !== 'complete'
    || !['early', 'no-results'].includes(event.completionReason ?? '')
    || event.pendingAssignments !== undefined || !event.courts.length
    || event.teams.filter((team) => team.active).length !== event.courts.length * 2) return false;
  const last = event.rounds.at(-1);
  if (!last || last.excludedReason !== 'ended-early' || last.completedAt !== undefined
    || last.matches.length !== event.courts.length
    || new Set(last.matches.map((match) => match.courtId)).size !== event.courts.length
    || event.rounds.some((round, index) => round.index !== index + 1)
    || event.rounds.slice(0, -1).some((round) => !round.completedAt || round.excludedReason)) return false;
  return validateAssignments(last.matches, event.courts, event.teams).length === 0;
}
