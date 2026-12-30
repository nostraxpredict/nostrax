import { useState } from "react";
import { BookOpen, ChevronDown, Copy } from "lucide-react";
import * as D from "./data";
import { MarketPlot } from "./Plot";
import { Badge, GameLabel, Mark, Menu, Save, Tabs, Title, percentOf, type Open } from "./Parts";
import { Activity } from "./Pages";
import { Ticket, type TicketState } from "./Ticket";
import { team } from "./teams";

type Props = { d: D.Demo; r: D.View; t: TicketState; open: Open; choose: (r: D.Round) => void };

function Book({ r, t }: { r: D.View; t: TicketState }) {
  const [side, set] = useState<D.Coin>(t.coin),
    b = D.book[side],
    gap = b.asks[0] && b.bids[0] ? b.asks[0].price - b.bids[0].price : null;
  if (r.status !== "LIVE") return <p className="muted">{r.block}</p>;
  return (
    <div id="bookBody">
      <div className="between bookTop">
        <div className="tabs">
          {D.coins.map((c) => (
            <button key={c} aria-pressed={side === c} onClick={() => set(c)}>
              {D.name(c)}
            </button>
          ))}
        </div>
        <small>{gap === null ? "" : "Spread " + D.cents(gap)}</small>
      </div>
      {!b.asks.length && !b.bids.length ? (
        <p className="muted">No offers right now</p>
      ) : (
        <div className="depth">
          {(["bids", "asks"] as const).map((k) => (
            <div key={k}>
              <div className="between muted">
                <span>{k === "bids" ? "Bids" : "Asks"}</span>Shares
              </div>
              {b[k].slice(0, D.rows).map((x) => (
                <div key={x.price} className={"between level " + k} style={D.depth(side, x.shares) as React.CSSProperties}>
                  <b>{D.cents(x.price)}</b>
                  {D.count(x.shares)}
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
function Disclosure({ r, t }: { r: D.View; t: TicketState }) {
  return (
    <details className="cryptoDisclosure">
      <summary>
        <b>Order book</b>
        <small>{D.money(r.volume)} Vol.</small>
      </summary>
      <Book key={D.market.key} r={r} t={t} />
    </details>
  );
}
const Contract = () =>
  D.contract ? (
    <a href={"https://stellar.expert/explorer/testnet/contract/" + D.contract} target="_blank" rel="noreferrer">
      Stellar contract ↗
    </a>
  ) : (
    <>Stellar Testnet</>
  );
function Rules({ r }: { r: D.View }) {
  const [tab, set] = useState<"Rules" | "Market context">("Rules"),
    event = D.isEvent();
  return (
    <section className="cryptoInfo">
      <Tabs tabs={["Rules", "Market context"] as const} value={tab} set={set} />
      {tab === "Rules" ? <p>{D.market.rule}</p> : <p>{event ? D.eventNote : "The price of a side is its chance: 62¢ means about 62%. A winning share pays $1. New orders stop one minute before the end, the result follows about half a minute after it."} {D.disclaimer}</p>}
      <div className="cryptoFacts">
        <div>
          <small>{event ? "Trading ends" : "Market window"}</small>
          <b>{r.event?.inGame ? "When the game is over" : event ? D.day(r.end) : "5 minutes"}</b>
        </div>
        {!event && (
          <div>
            <small>Result from</small>
            <b>Reflector oracle</b>
          </div>
        )}
        <div>
          <small>Settlement</small>
          <b>
            <Contract />
          </b>
        </div>
      </div>
    </section>
  );
}
function Trades({ d, r }: { d: D.Demo; r: D.View }) {
  const [tab, set] = useState<"Activity" | "Positions">("Activity"),
    own = D.coins.filter((c) => d.profile.positions[c] > 0);
  return (
    <section className="cryptoInfo">
      <Tabs tabs={["Activity", "Positions"] as const} value={tab} set={set} />
      <div id="activityBody">
        {r.upcoming || r.closed ? (
          <small>{D.isEvent() ? "This market is finished" : "Shown for the running round"}</small>
        ) : tab === "Activity" ? (
          <Activity rows={D.trades} />
        ) : !own.length ? (
          <small>You own no shares here. Everything you own is in your portfolio.</small>
        ) : (
          own.map((c) => (
            <div className="between line" key={c}>
              <b>{D.name(c)}</b>
              <span>{D.count(d.profile.positions[c])} shares</span>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
function Finished({ d, r, choose }: Omit<Props, "t" | "open">) {
  const event = D.isEvent();
  return (
    <div className="panel roundResult result trade-card">
      <small>{event ? "Market finished" : "Round finished"}</small>
      <strong>
        {!r.winner ? "Checking the result…" : r.winner === "TIE" ? "Tie" : event ? D.won(r.winner) : D.updown() ? D.name(r.winner) + " is right" : D.name(r.winner) + " wins"}
      </strong>
      {!event &&
        r.returns &&
        (D.updown() ? (["YES"] as const) : D.coins).map((c) => (
          <p key={c}>
            {D.updown() ? D.pair()[0] : D.name(c)} {D.pct(r.returns![c])}
          </p>
        ))}
      {d.signed && r.profit !== null && <p>Your result · {D.money(r.profit)}</p>}
      {r.winner && (
        <a href={`/api/rounds/${r.id}/proof`} target="_blank" rel="noreferrer">
          {event ? "View the saved result" : "View oracle prices"}
        </a>
      )}
      {r.resultTx && (
        <a href={D.txLink(r.resultTx)} target="_blank" rel="noreferrer">
          View the decision on Stellar
        </a>
      )}
      {!event && (
        <button className="primary wide" onClick={() => choose(D.current)}>
          Current round
        </button>
      )}
    </div>
  );
}
function CopyLink() {
  const [done, set] = useState("");
  return (
    <button
      aria-label="Share market"
      title="Copy link"
      onClick={() =>
        D.share()
          .then(() => set("Copied"))
          .catch(() => set("Could not copy"))
          .finally(() => setTimeout(() => set(""), 1800))
      }
    >
      {done || <Copy size={18} />}
    </button>
  );
}
function Others({ open }: { open: Open }) {
  const list = D.menu().filter((m) => m.key !== D.market.key);
  if (!list.length) return null;
  return (
    <div className="cryptoOther">
      <b>Other markets</b>
      {list.map((m) => {
        const c = D.cardOf(m);
        return (
          <button key={m.key} onClick={() => open(m.key)}>
            <Mark m={m} />
            <span className="grow">
              <b>{m.title}</b>
              <small>{D.isEvent(m) ? (c ? (m.playing ? D.gameState(c).label : (m.group === "sports" ? "Starts " : "Until ") + D.day(c.starts ?? c.end)) : D.blank) : "5 minutes"}</small>
            </span>
            <span className="chance">
              <b>{m.playing ? (c?.game?.score?.join(" – ") ?? D.blank) : percentOf(c?.chance.YES)}</b>
              <small>{m.playing ? m.names.join(" – ") : m.names[0]}</small>
            </span>
          </button>
        );
      })}
    </div>
  );
}
function Rail({ r, choose }: { r: D.View; choose: (r: D.Round) => void }) {
  const clock = D.useDemoClock(),
    sign = (q: D.Round) => (!q.winner ? "·" : q.winner === "TIE" ? "=" : D.updown() ? (q.winner === "YES" ? "▲" : "▼") : D.name(q.winner));
  const line = (q: D.Round) => ({ key: String(q.start), on: () => choose(q), text: D.stamp(q) + " · " + (q.winner ? D.won(q.winner) : D.statusOf(q) === "UPCOMING" ? "Upcoming" : "Checking") });
  const listed = [...D.tabs, ...D.future].some((q) => q.start === r.start);
  return (
    <div className="roundRail" aria-label="Rounds">
      <div className="roundHistory">
        <Menu title="Past rounds" className="roundMenuTrigger" label={<>Past <ChevronDown size={16} /></>} items={[...D.past].reverse().map(line)} />
        <span className="historySeparator" />
        {D.past.slice(-3).map((q) => (
          <button key={q.start} title={D.stamp(q)} aria-pressed={q.start === r.start} className={"historyResult " + (q.winner === "YES" ? "resultUp" : q.winner === "NO" ? "resultDown" : "")} onClick={() => choose(q)}>
            {sign(q)}
          </button>
        ))}
      </div>
      {!listed && (
        <button className="roundTime" aria-pressed="true">
          {D.time(r.start)}
        </button>
      )}
      {D.tabs.map((q) => (
        <button key={q.start} className="roundTime" aria-pressed={q.start === r.start} onClick={() => choose(q)}>
          {q === D.current && clock.left > 0 && <span className="currentRoundDot" />}
          {D.time(q.start)}
        </button>
      ))}
    </div>
  );
}
function Metrics({ r }: { r: D.View }) {
  const clock = D.useDemoClock();
  const timer = (
    <div className="cryptoTimer">
      <small>{r.closed ? "Winner" : r.upcoming ? "Starts" : "Time remaining"}</small>
      <strong>{r.closed ? (!r.winner ? "…" : r.winner === "TIE" ? "Tie" : D.name(r.winner)) : r.upcoming ? D.time(r.start) : clock.clock}</strong>
      <span>{r.closed || r.upcoming ? "" : r.status === "CLOSING" ? "Closing" : D.leader(r)}</span>
    </div>
  );
  if (!D.updown())
    return (
      <div className="cryptoMetrics coin-stats">
        {D.coins.map((c) => (
          <div key={c}>
            <small>{D.name(c)} return</small>
            <strong>{r.returns ? D.pct(r.returns[c]) : D.blank}</strong>
            <span>{r.upcoming || r.closed || D.live[c].price === null ? "" : D.money(D.live[c].price)}</span>
          </div>
        ))}
        {timer}
      </div>
    );
  const start = r.startPrice,
    now = start && r.returns ? start * (1 + r.returns.YES) : null;
  return (
    <div className="cryptoMetrics coin-stats priced">
      <div>
        <small>{r.closed ? "Final price" : "Current average (estimate)"}</small>
        <strong>{now ? D.money(now) : r.closed && r.returns ? D.pct(r.returns.YES) : D.blank}</strong>
        <span className={r.returns ? (r.returns.YES < 0 ? "red" : "green") : ""}>{now && start ? (now >= start ? "+" : "−") + D.money(Math.abs(now - start)) + " · " + D.pct(r.returns!.YES) : ""}</span>
      </div>
      <div>
        <small>Price to beat</small>
        <strong>{start ? D.money(start) : D.blank}</strong>
        <span>5-minute average</span>
      </div>
      {timer}
    </div>
  );
}
/** a five-minute round, or a politics question in the same layout */
export function MarketPage({ d, r, t, open, choose }: Props) {
  const [mode, set] = useState<"Price" | "Odds">("Price"),
    event = D.isEvent(),
    m = D.market;
  return (
    <main className="wrap cryptoEvent">
      <div className="cryptoBreadcrumb">
        <button onClick={() => d.go(event ? "Politics" : "Crypto")}>‹ {event ? "Politics" : "Cryptocurrency"}</button>
        {!event && (
          <>
            <span>/</span>
            <span>{D.pair().filter((x) => x !== "USD").join(" and ")}</span>
          </>
        )}
      </div>
      <div className="cryptoTitle">
        <Mark m={m} className="large" />
        <div className="grow">
          <h1>
            {m.title} {!event && <span>{D.duration}</span>}
          </h1>
          <small>{event ? m.question + " · Trading until " + D.day(r.end) : D.day(r.start).split(",")[0] + " · " + D.stamp(r) + " · Local time"}</small>
        </div>
        <CopyLink />
        <Save m={m} />
      </div>
      {D.maintenance && <p className="gold">{D.maintenance}</p>}
      <div className="cryptoLayout">
        <div className="cryptoMain">
          <section className="cryptoConsole market-card">
            {event ? (
              <div className="cryptoMetrics coin-stats">
                {D.coins.map((c) => (
                  <div key={c}>
                    <small>{D.name(c)}</small>
                    <strong>{r.status === "LIVE" ? percentOf(D.live[c].chance) : D.blank}</strong>
                    <span>Chance</span>
                  </div>
                ))}
                <div className="cryptoTimer">
                  <small>{r.closed ? "Result" : "Trading ends"}</small>
                  <strong>{r.winner ? D.won(r.winner) : D.day(r.end)}</strong>
                  <span>{r.status === "LIVE" ? "Open" : r.closed ? "Paid out" : "Waiting for the result"}</span>
                </div>
              </div>
            ) : (
              <Metrics r={r} />
            )}
            {r.upcoming ? (
              <div className="futureChart">The chart appears when this round opens.</div>
            ) : (
              <MarketPlot
                key={m.key + r.start}
                m={m}
                tall
                chart={r.chart}
                startPrice={r.startPrice ?? null}
                returns={r.closed ? null : r.returns}
                odds={mode === "Odds"}
                empty={r.closed ? (D.loadingChart(r) ? "Loading chart…" : "No chart for this round") : "Waiting for the first prices of this round"}
              />
            )}
            <div className="between cryptoTools">
              <small>{event ? "Odds from the order book" : mode === "Odds" ? "Odds from the order book" : r.closed ? D.resultNote : D.estimateNote}</small>
              {!event && <Tabs tabs={["Price", "Odds"] as const} value={mode} set={set} />}
            </div>
            {!event && <Rail r={r} choose={choose} />}
          </section>
          <Disclosure r={r} t={t} />
          <Rules r={r} />
          <Trades d={d} r={r} />
        </div>
        <aside className="cryptoSide">
          {r.closed ? (
            <Finished d={d} r={r} choose={choose} />
          ) : (
            <>
              <div className="cryptoTradeTitle">
                <Mark m={m} />
                <div>
                  <small>{event ? "Politics" : m.title + " · " + D.duration}</small>
                  <b>{D.name(t.coin)} selected</b>
                </div>
              </div>
              <Ticket d={d} r={r} t={t} />
            </>
          )}
          <Others open={open} />
        </aside>
      </div>
    </main>
  );
}
const Odd = ({ c, t, r, pick }: { c: D.Coin; t: TicketState; r: D.View; pick: (c: D.Coin) => void }) => {
  const label = D.name(c),
    price = r.status === "LIVE" ? D.quote(c, "Buy") : null;
  return (
    <button className={"odd " + (t.coin === c ? "chosen" : "")} style={{ background: team(label).color, borderColor: team(label).edge }} disabled={r.status !== "LIVE"} onClick={() => pick(c)}>
      <span>{label}</span> <b>{price ? D.cents(price) : D.blank}</b>
    </button>
  );
};
/** instead of the ticket while a game is played */
const Closed = ({ r }: { r: D.View }) => (
  <div className="panel roundResult result trade-card">
    <small>{r.event?.inGame ? "The game is over" : "The game has started"}</small>
    <strong>Trading is closed</strong>
    <p>{r.event && D.gameState({ ...r, ...r.event }).note}</p>
    <p>Your shares are in your portfolio. A winning share pays $1 by itself, you do not have to do anything.</p>
  </div>
);
/** on phones the ticket slides up from below */
function SideTicket({ d, r, t, choose, shown, show }: Omit<Props, "open"> & { shown: boolean; show: (v: boolean) => void }) {
  const full = D.teamNames(D.market),
    i = t.coin === "YES" ? 0 : 1,
    price = D.quote(t.coin, "Buy");
  return (
    <>
      <div className={"betcol " + (shown ? "show" : "")}>
        <button aria-label="Close ticket" className="closeBet" onClick={() => show(false)}>
          <span />
        </button>
        {r.closed ? (
          <Finished d={d} r={r} choose={choose} />
        ) : r.status === "CLOSING" ? (
          <Closed r={r} />
        ) : (
          <>
            <div className="cryptoTradeTitle">
              <Badge label={D.market.names[i]} name={full[i]} />
              <div>
                <small>{D.market.title}</small>
                <b>{team(D.market.names[i], full[i]).name}</b>
              </div>
            </div>
            <Ticket d={d} r={r} t={t} />
          </>
        )}
      </div>
      {shown && <button className="shade" aria-label="Dismiss" onClick={() => show(false)} />}
      {!shown && r.status === "LIVE" && (
        <button className="openBet primary" onClick={() => show(true)}>
          Trade · {D.name(t.coin)} {price ? D.cents(price) : ""}
        </button>
      )}
    </>
  );
}
function Court() {
  return (
    <div className="court">
      <svg viewBox="0 0 1050 235" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6">
        <path d="M110 1H940L1048 234H2Z M525 1V234" />
        <ellipse cx="525" cy="115" rx="96" ry="61" />
        {[false, true].map((x) => (
          <g key={String(x)} transform={x ? "translate(1050 0) scale(-1 1)" : ""}>
            <path d="M99 25H175C398 25 386 205 148 205H15 M77 74H260L243 157H38M100 91L78 139M86 115H69" />
            <ellipse cx="252" cy="115" rx="55" ry="41" />
            <ellipse cx="108" cy="115" rx="14" ry="10" />
            <path d="M108 76Q186 115 80 155 M79 24V75L48 140V10L79 24M48 10L79 5V24" />
          </g>
        ))}
      </svg>
      <h1>NBA Hub</h1>
      <span>When a game starts, the next one opens.</span>
    </div>
  );
}
/** games that have started: score, state and what happens with the money */
function Played({ list, open }: { list: D.Market[]; open: Open }) {
  return (
    <>
      {list.map((m) => {
        const c = D.cardOf(m),
          g = c && D.gameState(c),
          full = D.teamNames(m);
        return (
          <article className={"linecard playedGame" + (m.playing ? " playing" : "")} key={m.key}>
            <div className="between mini">
              <span>{g ? <GameLabel g={g} /> : D.blank}　{c ? D.money(c.volume) : D.blank} Vol</span>
              {c?.open ? (
                <button className="gold tradeGame" onClick={() => open(m.key)}>
                  Trade
                </button>
              ) : (
                <span>{c?.winner ? D.won(c.winner, m.key) + " · " : ""}{g?.note}</span>
              )}
            </div>
            {D.coins.map((s, i) => (
              <div className="gamerow" key={s}>
                <span className="teamName">
                  <Badge label={m.names[i]!} name={full[i]} />
                  <Title m={m} open={open}>
                    {team(m.names[i]!, full[i]).name}
                  </Title>
                </span>
                <b className="points">{g?.score?.[i] ?? D.blank}</b>
              </div>
            ))}
          </article>
        );
      })}
    </>
  );
}
/** the overview of the NBA games; the ticket trades the game in the list */
export function NBA(p: Props) {
  const { d, r, t } = p,
    m = D.game(),
    [book, showBook] = useState(false),
    [shown, show] = useState(false);
  const pick = (c: D.Coin) => {
    t.pick(c);
    show(true);
  };
  const ready = m && m.key === D.market.key,
    full = m ? D.teamNames(m) : null,
    started = D.recentGames(),
    playing = started.filter((x) => x.playing),
    over = started.filter((x) => !x.playing);
  return (
    <main className="wrap sports">
      <Court />
      {!!playing.length && <h2 className="gamesHead">Being played now</h2>}
      <Played list={playing} open={p.open} />
      {!m || !full ? (
        <div className="none">{D.markets.some((m) => m.group === "sports" && m.playing && m.open) ? "The next game appears here by itself." : "No game is open right now. The next one appears here by itself."}</div>
      ) : !ready ? (
        <div className="none">Loading…</div>
      ) : (
        <div className="sportgrid">
          <div className="grow">
            <div className="gamerow boardhead">
              <small>Next game</small>
              <small>Moneyline</small>
            </div>
            <article className="linecard">
              <div className="between mini">
                <span>
                  Starts {D.day(r.event?.starts ?? r.end)}　{D.money(r.volume)} Vol
                </span>
                <button title="Order book" aria-label="Order book" aria-expanded={book} onClick={() => showBook(!book)}>
                  <BookOpen size={15} />
                </button>
              </div>
              {D.coins.map((c, i) => (
                <div className="gamerow" key={c}>
                  <span className="teamName">
                    <Badge label={m.names[i]!} name={full[i]} />
                    <Title m={m} open={p.open}>
                      {team(m.names[i]!, full[i]).name}
                    </Title>
                  </span>
                  <Odd c={c} t={t} r={r} pick={pick} />
                </div>
              ))}
              {book && (
                <div className="sportDepth">
                  <Book r={r} t={t} />
                </div>
              )}
            </article>
            <p className="muted">{D.eventNote}</p>
          </div>
          <SideTicket d={d} r={r} t={t} choose={p.choose} shown={shown} show={show} />
        </div>
      )}
      {!!over.length && <h2 className="gamesHead">Finished in the last 24 hours</h2>}
      <Played list={over} open={p.open} />
    </main>
  );
}
export function Game(p: Props) {
  const { d, r, t } = p,
    m = D.market,
    names = D.teamNames(m),
    g = r.event && (!r.event.open || D.started({ ...r, ...r.event })) ? D.gameState({ ...r, ...r.event }) : null,
    [shown, show] = useState(false);
  const pick = (c: D.Coin) => {
    t.pick(c);
    show(true);
  };
  const list = D.menu().filter((x) => x.group === "sports");
  return (
    <main className="wrap sports">
      <div className="sportgrid match">
        <div className="sportnav">
          <button onClick={() => d.go("NBA")}>
            <b className="gold">●</b> All NBA games
          </button>
          <hr />
          <small>Game markets</small>
          {list.map((x) => (
            <button key={x.key} className={x.key === m.key ? "gold" : ""} onClick={() => p.open(x.key)}>
              {x.names[0]} – {x.names[1]}
            </button>
          ))}
        </div>
        <div className="matchbody">
          <button className="muted" onClick={() => d.go("NBA")}>
            Sports　·　NBA
          </button>
          <div className="between gameTitle">
            <h1>{m.title}</h1>
            <div className="between">
              <Save m={m} />
              <CopyLink />
            </div>
          </div>
          {D.maintenance && <p className="gold">{D.maintenance}</p>}
          <div className="scoreboard">
            {D.coins.map((c, i) => (
              <div key={c}>
                <Badge big label={m.names[i]!} name={names[i]} />
                <strong>{team(m.names[i]!, names[i]).name}</strong>
              </div>
            ))}
            <div className="score">
              {g?.score ? g.score[0] + " – " + g.score[1] : r.winner ? D.won(r.winner) : "vs"}
              {g && <GameLabel g={g} />}
              <small>{g ? (g.score && r.winner ? D.won(r.winner) + " · " : "") + g.note : "Starts " + D.day(r.event?.starts ?? r.end)}</small>
            </div>
          </div>
          <div className="between muted">
            <small>{D.money(r.volume)} Vol.</small>
            <small>{r.event?.inGame ? (r.event.open ? "Trading stays open during the game" : "Trading ended with the game") : g ? "Trading ended when the game started" : "Trading ends when the game starts"}</small>
          </div>
          <div className="cryptoConsole gamePlot">
            <MarketPlot m={m} chart={r.chart} startPrice={null} tall />
            {g && !r.event?.inGame && <small className="muted oddsNote">Odds before the game, until trading closed</small>}
          </div>
          <h2>Game Lines</h2>
          <section className="linecard">
            <div className="linerow">
              <div>
                <b>Moneyline</b>
                <small>{D.money(r.volume)} Vol.</small>
              </div>
              {D.coins.map((c) => (
                <Odd key={c} c={c} t={t} r={r} pick={pick} />
              ))}
            </div>
          </section>
          <Disclosure r={r} t={t} />
          <Rules r={r} />
          <Trades d={d} r={r} />
        </div>
        <div className="sideBox">
          <SideTicket d={d} r={r} t={t} choose={p.choose} shown={shown} show={show} />
          <Others open={p.open} />
        </div>
      </div>
    </main>
  );
}
