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
      {!rows.length && <small>No trades yet</small>}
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
          <i className="chev left" /> {D.cameFrom === "Market" ? D.market.title : "Markets"}
        </button>
      </div>
      <h1>{name}</h1>
      {!d.screen && <Feedback d={d} />}
      {children}
    </main>
  );
}
/** The home page: one card per market. A side opens its market with that side chosen. */
export function Home({ d, open }: { d: D.Demo; open: (key: string, coin?: D.Coin) => void }) {
  return (
    <main className="wrap home">
      <div className="home-head">
        <div>
          <h1>What happens next?</h1>
          <p>Pick a side, sell whenever you like or wait for the result. A winning share pays $1.</p>
        </div>
        <button className="demo-badge" onClick={() => d.go("Leaderboard")}>
          Leaderboard
        </button>
      </div>
      {D.maintenance && <p className="gold">{D.maintenance}</p>}
      {!d.screen && <Feedback d={d} />}
      <div className="cards">
        {D.menu().map((m) => {
          const c = D.cardOf(m),
            event = D.isEvent(m);
          return (
            <article className="market-tile" key={m.key}>
              <div className="tile-top">
                <span className="tile-icons">
                  {D.icons(m).map((x) => (
                    <img key={x} src={x} alt="" />
                  ))}
                </span>
                <span className="tile-kind">{event ? (m.group === "sports" ? "Sports" : "Politics") : "Every " + D.lengthLabel}</span>
                <span className="tile-time">
                  {!c ? D.blank : event ? (c.closing ? "Trading ended" : "Until " + D.day(c.end)) : <><i className="live" /> {c.clock}</>}
                </span>
              </div>
              <h2>
                <a
                  href={D.pathOf(m.key)}
                  onClick={(e) => {
                    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
                    e.preventDefault();
                    open(m.key);
                  }}
                >
                  {m.title}
                </a>
              </h2>
              <p className="tile-note">{(!event && c?.leader) || m.question}</p>
              <div className="tile-bar" aria-hidden="true">
                <i style={{ width: Math.round((c?.chance.YES ?? 0.5) * 100) + "%" }} />
              </div>
              <div className="tile-sides">
                {D.coins.map((s) => (
                  <button key={s} className={"outcome " + (s === "YES" ? "active" : "")} onClick={() => open(m.key, s)}>
                    <span>{D.outcome(s, m.key)}</span>
                    <strong>{c && !c.closing && c.ask[s] !== null ? D.cents(c.ask[s]!) : D.blank}</strong>
                  </button>
                ))}
              </div>
              <div className="tile-foot">
                <span>{c ? D.money(c.volume) : D.blank} Vol.</span>
                <span>{event ? "Result from Predict.fun" : "Decided by Reflector"}</span>
              </div>
            </article>
          );
        })}
      </div>
      <p className="legal">{D.disclaimer}</p>
      <footer>
        <span>© Nostrax</span>
        <button onClick={() => d.go("Leaderboard")}>Leaderboard</button>
      </footer>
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
