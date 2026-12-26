import { useEventStore } from '@/store/eventStore';
import { isMatchResultEntered } from '@/logic/kocRules';
import type { Match } from '@/types/domain';

export function ConfirmZeroScoreButton({ match, courtName }: { match: Match; courtName: string }) {
  const setMatchScore = useEventStore((state) => state.setMatchScore);
  if (isMatchResultEntered(match) || match.scoreA !== 0 || match.scoreB !== 0) return null;
  return <button type="button" className="tv-tie-btn tv-zero-confirm" aria-label={`Confirm played 0–0 on ${courtName}`}
    onClick={() => setMatchScore(match.id, 0, 0)}>Confirm played 0–0</button>;
}
