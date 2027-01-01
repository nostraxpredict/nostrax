import { useEffect, useState, type ReactNode } from "react";
import * as D from "./data";
import { Page } from "./Pages";

const icons = {
  copy: "M9 9V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-4M5 9h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2Z",
  done: "m5 12.5 4.5 4.5L19 7.5",
  edit: "m4 20 1-4.5L16.5 4a2.1 2.1 0 0 1 3 0l.5.5a2.1 2.1 0 0 1 0 3L8.5 19 4 20ZM14 6.5l3.5 3.5",
  open: "M14 4h6v6M20 4l-9 9M17 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h4",
  search: "M20 20l-4-4M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z",
};
function Icon({ name }: { name: keyof typeof icons }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d={icons[name]} />
    </svg>
  );
}
/** A picture made from the name: the same name always gives the same colours. */
function avatar(name: string) {
  let h = 7;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const a = h % 360,
    b = (a + 70 + (h % 90)) % 360,
    c = (a + 200) % 360;
  return {
    background: `radial-gradient(circle at 25% 75%, hsl(${b} 65% 62%), transparent 55%), radial-gradient(circle at 75% 80%, hsl(${c} 55% 50%), transparent 55%), hsl(${a} 60% 42%)`,
  };
}
const signed = (v: number) => (v > 0 ? "+" : "") + D.money(v);

function ProfitChart({ stats, period }: { stats: D.Stats; period: D.Range }) {
  const [at, hover] = useState<number>();
  useEffect(() => hover(undefined), [period]);
  const w = 440,
    h = 150,
    end = D.nowMs(),
    from = period === "ALL" ? Math.min(stats.line[0]?.time ?? end, end) - 300_000 : stats.from;
  // starts at zero, moves at the end of every finished round, stays there until now
  const line = [{ time: from, profit: 0 }, ...stats.line, { time: end, profit: stats.line.at(-1)?.profit ?? 0 }];
  const top = Math.max(...line.map((p) => p.profit)),
    low = Math.min(...line.map((p) => p.profit)),
    size = top - low || 1;
  const x = (t: number) => (w * (t - from)) / Math.max(1, end - from),
    y = (v: number) => (top === low ? h / 2 : 8 + ((top - v) / size) * (h - 40));
  const path = line.map((p) => `${x(p.time).toFixed(1)},${y(p.profit).toFixed(1)}`).join(" ");
  const shown = at === undefined ? undefined : line[at];
  return (
    <>
      <strong className="profit-value">{signed(shown?.profit ?? line.at(-1)!.profit)}</strong>
      <small className="profit-when">{shown ? D.when(shown.time) : "Finished rounds"}</small>
      <svg
        className="profit-chart"
        viewBox={`0 0 ${w} ${h}`}
        preserveAspectRatio="none"
        role="img"
        aria-label="Profit or loss over time"
        onPointerLeave={() => hover(undefined)}
        onPointerMove={(e) => {
          const b = e.currentTarget.getBoundingClientRect(),
            px = ((e.clientX - b.left) / b.width) * w;
          hover(line.reduce((best, p, i) => (Math.abs(x(p.time) - px) < Math.abs(x(line[best]!.time) - px) ? i : best), 0));
        }}
      >
        <defs>
          <linearGradient id="profitFill" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor="#fdda24" stopOpacity="0.32" />
            <stop offset="1" stopColor="#fdda24" stopOpacity="0" />
          </linearGradient>
        </defs>
        <polygon fill="url(#profitFill)" points={`0,${h} ${path} ${w},${h}`} />
        <polyline fill="none" stroke="#fdda24" strokeWidth="2" vectorEffect="non-scaling-stroke" points={path} />
        {shown && (
          <line x1={x(shown.time)} x2={x(shown.time)} y1="0" y2={h} stroke="#777" vectorEffect="non-scaling-stroke" />
        )}
      </svg>
    </>
  );
}
function Market({ market, coin, start, note }: { market: string; coin: D.Coin; start: number; note: string }) {
  return (
    <td className="market-cell">
      <img src={D.icon(coin, market)} alt="" />
      <span>
        <b>{D.outcome(coin, market)}</b>
        <small>
          {D.titleOf(market)} · {D.when(start)} · {note}
        </small>
      </span>
    </td>
  );
}
function Table({ heads, empty, children }: { heads: string[]; empty: string; children: ReactNode[] }) {
  return (
    <div className="scroll">
      <table className="positions-table">
        <thead>
          <tr>
            {heads.map((x) => (
              <th key={x}>{x}</th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
      {!children.length && <p className="empty">{empty}</p>}
    </div>
  );
}
export function Portfolio({ d, sell, rename }: { d: D.Demo; sell: (q: { market: string; coin: D.Coin; start: number; shares: number }) => void; rename: () => void }) {
  const p = d.profile,
    s = p.stats;
  const [range, setRange] = useState<D.Range>("1D"),
    [tab, setTab] = useState("Positions"),
    [closed, setClosed] = useState(false),
    [words, search] = useState(""),
    [sort, setSort] = useState("Value"),
    [copied, setCopied] = useState(false);
  const finished = p.results.length;
  useEffect(() => {
    if (d.signed) void D.loadStats(range).catch(() => {});
  }, [d.signed, range, finished && p.results[0]!.id, p.history[0]?.id]);
  if (!d.signed)
    return (
      <Page d={d} name="Portfolio">
        <section className="card">
          {d.checking ? (
            <p>Loading…</p>
          ) : (
            <>
              <p>Log in to see your balance, positions and results.</p>
              <button className="trade-button" disabled={!!d.pending} onClick={d.start}>
                Log in
              </button>
            </>
          )}
        </section>
      </Page>
    );
  // "sol wins" must not find every row of "BTC vs SOL", nor "down" every row of "BTC Up or Down": such a title only counts when it is typed as such
  const match = (market: string, text: string) => {
    const title = D.titleOf(market).toLowerCase();
    const wanted = words.trim().toLowerCase(),
      row = text.toLowerCase() + (title.includes(" vs ") ? "" : " " + title.replace(" up or down", ""));
    return title.includes(wanted) && /\svs?$|\svs\s|\sor?$|\sor\s/.test(wanted) ? true : wanted.split(/\s+/).every((x) => row.includes(x));
  };
  const open = D.openPositions()
    .filter((q) => match(q.market, `${D.outcome(q.coin, q.market)} ${D.when(q.start)}`))
    .sort((a, b) => (sort === "Value" ? (b.value ?? 0) - (a.value ?? 0) : b.start - a.start));
  const done = p.results
    .filter((q) => match(q.market, `${q.coins.map((c) => D.outcome(c.coin, q.market)).join(" ")} ${D.when(q.start)}`))
    .sort((a, b) => (sort === "Value" ? b.profit - a.profit : b.start - a.start));
  const value = D.openPositions().reduce((a, q) => a + (q.value ?? 0), 0);
  return (
    <Page d={d} name="Portfolio">
      <div className="page-grid">
        <section className="card profile-card">
          <div className="profile-head">
            <i className="avatar" style={avatar(d.username)} />
            <div>
              <h2>{d.username}</h2>
              <small>{s ? "Joined " + D.month(s.joined) : D.blank}</small>
            </div>
            <div className="profile-icons">
              <button
                aria-label="Copy Stellar address"
                title={copied ? "Copied" : "Copy Stellar address"}
                onClick={() =>
                  navigator.clipboard.writeText(D.address()).then(
                    () => {
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    },
                    () => {},
                  )
                }
              >
                <Icon name={copied ? "done" : "copy"} />
              </button>
              <button aria-label="Change username" title="Change username" disabled={!!d.pending} onClick={rename}>
                <Icon name="edit" />
              </button>
              <a
                aria-label="View account on Stellar"
                title="View account on Stellar"
                href={`https://stellar.expert/explorer/testnet/account/${D.address()}`}
                target="_blank"
                rel="noreferrer"
              >
                <Icon name="open" />
              </a>
            </div>
          </div>
          <span className="chip">Test dollars, no real money</span>
          <div className="stats">
            <div>
              <strong>{D.money(value)}</strong>
              <small>Positions value</small>
            </div>
            <div>
              <strong>{s && s.best > 0 ? D.money(s.best) : D.blank}</strong>
              <small>Biggest win</small>
            </div>
            <div>
              <strong>{s ? s.rounds : D.blank}</strong>
              <small>Rounds traded</small>
            </div>
          </div>
          <dl>
            <dt>Trading balance</dt>
            <dd className="gold">{D.money(p.balance)}</dd>
            <dt>In your wallet</dt>
            <dd>{D.funds ? D.money(D.funds.wallet) : D.blank}</dd>
            <dt>Total profit/loss</dt>
            <dd>{s ? signed(s.profit) : D.blank}</dd>
            <dt>Total volume</dt>
            <dd>{s ? D.money(s.traded) : D.blank}</dd>
          </dl>
          {D.funds?.waiting && !d.pending && (
            <div className="waiting">
              <p>A withdrawal of {D.money(D.funds.waiting.amount)} is waiting.</p>
              <button onClick={d.finishWithdrawal}>Finish</button>
              <button onClick={d.cancelWithdrawal}>Cancel it</button>
            </div>
          )}
          <div className="profile-buttons">
            <button className="trade-button" disabled={!!d.pending || !D.funds} onClick={() => d.open(D.addMoney)}>
              Deposit
            </button>
            <button className="secondary" disabled={!!d.pending || !D.funds || !!D.funds.waiting} onClick={() => d.open(D.takeMoney)}>
              Withdraw
            </button>
          </div>
        </section>
        <section className="card profit-card">
          <div className="profit-head">
            <span>
              <i /> Profit/Loss
            </span>
            <div className="ranges">
              {D.ranges.map((r) => (
                <button key={r} className={r === range ? "active" : ""} onClick={() => setRange(r)}>
                  {r}
                </button>
              ))}
            </div>
          </div>
          {s ? <ProfitChart stats={s} period={s.range} /> : <p className="empty">Loading…</p>}
        </section>
      </div>
      <div className="page-tabs">
        {["Positions", "Open orders", "Activity"].map((x) => (
          <button key={x} className={x === tab ? "active" : ""} onClick={() => setTab(x)}>
            {x}
            {x === "Open orders" && d.orders.length > 0 && <i>{d.orders.length}</i>}
          </button>
        ))}
      </div>
      {tab === "Positions" && (
        <>
          <div className="filters">
            <div className="segment">
              <button className={closed ? "" : "active"} onClick={() => setClosed(false)}>
                Active
              </button>
              <button className={closed ? "active" : ""} onClick={() => setClosed(true)}>
                Closed
              </button>
            </div>
            <label className="search">
              <Icon name="search" />
              <input
                aria-label="Search positions"
                placeholder="Search positions"
                value={words}
                onChange={(e) => search(e.target.value)}
              />
            </label>
            <label className="select-wrap">
              <select aria-label="Sort by" value={sort} onChange={(e) => setSort(e.target.value)}>
                <option value="Value">{closed ? "Profit" : "Value"}</option>
                <option value="Newest">Newest</option>
              </select>
            </label>
          </div>
          {closed ? (
            <Table heads={["Market", "Avg", "Result", "Profit"]} empty="No positions found">
              {done.map((q) => (
                <tr key={q.id}>
                  <Market
                    market={q.market}
                    coin={q.coins[0]?.coin ?? "YES"}
                    start={q.start}
                    note={q.coins.map((c) => `${D.count(c.shares)} ${D.name(c.coin, q.market)} bought`).join(", ")}
                  />
                  <td>{q.coins.map((c) => (c.avg === null ? D.blank : D.cents(c.avg))).join(" / ") || D.blank}</td>
                  <td>{D.won(q.winner, q.market)}</td>
                  <td className={q.profit > 0 ? "gold" : ""}>
                    <b>{signed(q.profit)}</b>
                  </td>
                </tr>
              ))}
            </Table>
          ) : (
            <Table heads={["Market", "Avg", "Current", "Value", ""]} empty="No positions found">
              {open.map((q) => (
                <tr key={q.id}>
                  <Market market={q.market} coin={q.coin} start={q.start} note={D.count(q.shares) + " shares"} />
                  <td>{q.avg === null ? D.blank : D.cents(q.avg)}</td>
                  <td>{q.price === null ? D.blank : D.cents(q.price)}</td>
                  <td>
                    <b>{q.value !== null ? D.money(q.value) : q.running ? D.blank : "Waiting for result"}</b>
                  </td>
                  <td>
                    {q.running && (
                      <button className="another" disabled={!!d.pending} onClick={() => sell(q)}>
                        Sell
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </Table>
          )}
        </>
      )}
      {tab === "Open orders" && (
        <>
        <Table heads={["Market", "Side", "Price", "Total", ""]} empty="No open orders">
          {d.orders.map((o) => (
            <tr key={o.id}>
              <Market market={o.market} coin={o.coin} start={o.start} note={D.count(o.shares) + " shares"} />
              <td>{o.side}</td>
              <td>{D.cents(o.price)}</td>
              <td>
                <b>{D.money(o.price * o.shares)}</b>
              </td>
              <td>
                <button className="another" disabled={!!d.pending} onClick={() => d.cancel(o)}>
                  Cancel
                </button>
              </td>
            </tr>
          ))}
        </Table>
        {p.removed.length > 0 && (
          <>
            <p className="gold">These orders were taken out because the money or shares for them were no longer there.</p>
            <Table heads={["Market", "Side", "Price", "Total"]} empty="">
              {p.removed.map((o) => (
                <tr key={o.id}>
                  <Market market={o.market} coin={o.coin} start={o.start} note={D.count(o.shares) + " shares"} />
                  <td>{o.side}</td>
                  <td>{D.cents(o.price)}</td>
                  <td>{D.money(o.price * o.shares)}</td>
                </tr>
              ))}
            </Table>
          </>
        )}
        </>
      )}
      {tab === "Activity" && (
        <Table heads={["Market", "Side", "Price", "Total", "Stellar"]} empty="No trades yet">
          {p.history.map((t) => (
            <tr key={t.id}>
              <Market market={t.market} coin={t.coin} start={t.start} note={`${D.count(t.shares)} shares · ${D.ago(t.at)}`} />
              <td>{t.side}</td>
              <td>{D.cents(t.price)}</td>
              <td>
                <b>{D.money(t.total)}</b>
              </td>
              <td>
                {t.tx ? (
                  <a href={`https://stellar.expert/explorer/testnet/tx/${t.tx}`} target="_blank" rel="noreferrer">
                    View
                  </a>
                ) : (
                  <small>Settling…</small>
                )}
                {t.done ? (
                  <a className="checkIt" href={D.checkLink(t.roundId)} target="_blank" rel="noreferrer">
                    Check
                  </a>
                ) : (
                  t.receipt && <small className="checkIt" title="Our signed promise: your order has this place in the record of this market. The record is published when the market is finished.">Receipt #{t.receipt}</small>
                )}
              </td>
            </tr>
          ))}
        </Table>
      )}
    </Page>
  );
}
