import { useLayoutEffect, useRef } from 'react';
import type { CSSProperties } from 'react';
import type { EventState } from '@/types/domain';
import { finalResults, type FinalRow } from '@/logic/finalResults';
import { ChampionsStage } from './ChampionsStage';
import { BrandLogo } from './BrandLogo';
import { Icons } from './Icons';

function ResultsTable({ rows }: { rows: FinalRow[] }) {
  return (
    <section className="kc-table" aria-label="Final standings">
      <h2>Final standings <span>{rows.length} teams</span></h2>
      <div className="kc-scroll" tabIndex={0} role="region" aria-label="All teams ranked">
        <table style={{ '--rows': rows.length + 1 } as CSSProperties}>
          <thead><tr>
            <th scope="col">#</th><th scope="col">Team</th>
            <th scope="col" aria-label="Wins and losses">W–L</th>
            <th scope="col" aria-label="Game difference" title="Game difference">GD</th>
            <th scope="col">Pts</th>
          </tr></thead>
          <tbody>{rows.map(row => (
            <tr key={row.teamId} data-rank={row.place}>
              <td>{row.place}</td>
              <th scope="row" title={row.players}>
                <span>{row.label}</span>
                {row.label !== row.players && <small>{row.players}</small>}
              </th>
              <td>{row.wins}–{row.losses}</td><td>{row.difference}</td><td>{row.total}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </section>
  );
}

export function TvCompleteView({ event }: { event: EventState }) {
  const rows = finalResults(event);
  const header = useRef<HTMLHeadingElement>(null);
  const podium = [rows[1], rows[0], rows[2]].filter(Boolean);
  const count = event.rounds.filter(round => round.completedAt).length;
  useLayoutEffect(() => {
    header.current?.focus({ preventScroll: true });
    document.scrollingElement?.scrollTo({ top: 0, behavior: 'instant' });
  }, [event.id]);

  return (
    <main className="kc-final">
      <header className="kc-title">
        <BrandLogo alt="" />
        <h1 tabIndex={-1} ref={header}>{event.name}</h1>
        <p>{event.venue && <span>{event.venue} · </span>}{event.completionReason === 'early' && 'Ended early · '}{count} {count === 1 ? 'round' : 'rounds'} played</p>
      </header>
      {!rows.length ? (
        <section className="kc-empty">
          <h2>No results recorded</h2>
          <p>No scored rounds were completed. There’s no winner for this event.</p>
        </section>
      ) : (
        <div className="kc-body">
          <section className="kc-stage" aria-label="Tournament podium">
            <div className="kc-show">
              <div className="kc-winner">
                <p><Icons.Crown className="icon" /> Champions</p>
                <h2 title={rows[0].players}>{rows[0].label}</h2>
              </div>
              <ChampionsStage places={podium.length} />
              <ol className="kc-pairs">
                {podium.map(row => (
                  <li key={row.teamId} data-rank={row.place} value={row.place}>
                    <b>{['', '1st', '2nd', '3rd'][row.place]}</b>
                    <strong title={row.players}>{row.players}</strong>
                    <span>{row.total} pts</span>
                  </li>
                ))}
              </ol>
            </div>
          </section>
          <ResultsTable rows={rows} />
        </div>
      )}
    </main>
  );
}
