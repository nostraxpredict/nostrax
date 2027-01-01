import type { ReactNode } from "react";
import * as D from "./data";

export function Feedback({ d }: { d: D.Demo }) {
  return (
    <div className={"trade-feedback " + (d.error ? "error" : "")} role="status">
      {d.pending || d.error || d.notice}
    </div>
  );
}
export function Activity({ rows }: { rows: D.Trade[] }) {
  return (
    <>
      {!rows.length && <small>No recent trades</small>}
      {rows.map((t) => (
        <div className="activity-row" key={t.id}>
          <b>
            {t.side} {D.name(t.coin)}
          </b>
          <span>
            {D.count(t.shares)} @ {D.cents(t.price)}
          </span>
          <small>{D.ago(t.at)}</small>
        </div>
      ))}
    </>
  );
}
export function Page({ d, name, children }: { d: D.Demo; name: string; children: ReactNode }) {
  return (
    <main className="wrap page">
      <div className="breadcrumb">
        <button className="back" onClick={() => d.go(D.cameFrom)}>
          <i className="chev left" /> {D.cameFrom === "Market" ? D.market.title : D.cameFrom === "Sports" ? "Sports" : "Markets"}
        </button>
      </div>
      <h1>{name}</h1>
      {!d.screen && <Feedback d={d} />}
      {children}
    </main>
  );
}
export function Leaderboard({ d, period, setPeriod }: { d: D.Demo; period: string; setPeriod: (p: string) => void }) {
  const board = D.leaderboard[period];
  return (
    <Page d={d} name="Leaderboard">
      <p className="page-note">
        Ranked by profit in test dollars. At least {D.minRounds} finished rounds are needed. No prizes.
      </p>
      <section className="card">
        <div className="details-tabs">
          {D.periods.map((p) => (
            <button key={p} className={p === period ? "active" : ""} onClick={() => setPeriod(p)}>
              {p}
            </button>
          ))}
        </div>
        {!board ? (
          <p>Loading…</p>
        ) : board.length ? (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Rank</th>
                  <th>Username</th>
                  <th>Profit</th>
                  <th>Rounds</th>
                  <th>Wins</th>
                  <th>Traded</th>
                </tr>
              </thead>
              <tbody>
                {board.map((b) => (
                  <tr key={b.username} className={d.signed && b.username === d.username ? "own" : ""}>
                    <td>{b.rank}</td>
                    <td>
                      {b.username}
                      {d.signed && b.username === d.username ? " (you)" : ""}
                    </td>
                    <td className="gold">{D.money(b.profit)}</td>
                    <td>{b.rounds}</td>
                    <td>{b.wins}</td>
                    <td>{D.money(b.traded)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p>No rankings yet.</p>
        )}
      </section>
    </Page>
  );
}
