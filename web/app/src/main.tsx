import { createRoot } from "react-dom/client";
import { Fragment, lazy, Suspense, useEffect, useRef, useState } from "react";
import * as D from "./data";
import { Chart } from "./Chart";
import { Activity, Feedback, Home, Leaderboard } from "./Pages";
import { Portfolio } from "./Portfolio";
import { setAuth } from "./auth";
import "./style.css";

const Privy = lazy(() => import("./privy"));
// Automatic page tests bring their own login. It gives no rights: the server checks every login itself.
const testLogin = (globalThis as { __nostraxTestLogin?: (set: typeof setAuth) => void }).__nostraxTestLogin;

function Pair() {
  return (
    <div className="pair">
      {D.icons().map((x, i) => (
        <Fragment key={x}>
          {i > 0 && <span className="vs">VS</span>}
          <img src={x} alt="" />
        </Fragment>
      ))}
    </div>
  );
}
function Details({ r, coin }: { r: D.View; coin: D.Coin }) {
  const [tab, set] = useState("Rules");
  return (
    <section className="details">
      <details open>
        <summary>
          <b>Order book · {D.name(coin)}</b>
          <span>{D.money(r.volume)} Vol.</span>
        </summary>
        <div id="bookBody">
          {r.status !== "LIVE" ? (
            r.block
          ) : !D.book[coin].asks.length && !D.book[coin].bids.length ? (
            "No offers right now"
          ) : (
            <div className="book-grid">
              {(["bids", "asks"] as const).map((k) => (
                <div key={k}>
                  <div className="book-title">
                    {k === "bids" ? "Bids" : "Asks"} · Shares
                  </div>
                  {D.book[coin][k].slice(0, D.rows).map((o) => (
                    <div
                      key={o.price}
                      className={"book-row " + (k === "bids" ? "bid" : "ask")}
                      style={D.depth(coin, o.shares) as React.CSSProperties}
                    >
                      <b>{D.cents(o.price)}</b>
                      <span>{D.count(o.shares)}</span>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>
      </details>
      <div className="info-panel">
        <div className="details-tabs">
          {["Rules", "Market context"].map((s) => (
            <button
              key={s}
              onClick={() => set(s)}
              className={tab === s ? "active" : ""}
            >
              {s}
            </button>
          ))}
        </div>
        <div id="detailsBody">
          <p>{D.market.rule}</p>
          {tab !== "Rules" && (
            <p>
              {D.disclaimer} {D.isEvent() ? D.eventNote : D.closingMessage}
            </p>
          )}
        </div>
      </div>
      <div className="info-panel">
        <div className="details-tabs">
          <b>Recent trades</b>
        </div>
        <div id="activityBody">
          {r.upcoming || r.closed ? (
            D.isEvent() ? "This market is finished" : "Shown for the running round"
          ) : (
            <Activity rows={D.trades} />
          )}
        </div>
      </div>
    </section>
  );
}
function App() {
  const d = D.useDemo(),
    clock = D.useDemoClock();
  const [round, change] = useState<number | null>(null),
    [coin, pick] = useState<D.Coin>(D.initialCoin),
    [side, setSide] = useState("Buy"),
    [mode, setMode] = useState(D.tap),
    [amount, setAmount] = useState(D.initialAmount),
    [limit, setLimit] = useState(D.initialLimit);
  const [period, setPeriod] = useState(D.firstPeriod),
    [name, setName] = useState(""),
    [copy, setCopy] = useState("");
  const dialog = useRef<HTMLDialogElement>(null),
    ticketRef = useRef<HTMLElement>(null);
  const shown = D.roundAt(round);
  D.useChart(shown);
  useEffect(() => {
    if (d.screen === "Username") D.suggestName().then((v) => setName((old) => old || v));
  }, [d.screen]);
  const r = D.viewRound(shown),
    sale = side === "Sell",
    manual = mode === "Limit",
    t = d.ticketFor(coin, side, mode, amount, limit);
  const disabled = !!r.block || !!d.pending;
  useEffect(() => {
    if (d.screen) dialog.current?.showModal();
    else dialog.current?.close();
  }, [d.screen]);
  useEffect(() => {
    change(null);
    pick(D.initialCoin);
  }, [D.market.key]);
  useEffect(() => {
    if (D.current.start === round) change(null);
  }, [D.current.start, round]);
  useEffect(() => {
    if (d.page !== "Leaderboard") return;
    const load = () => void D.loadBoard(period).catch(() => {});
    load();
    const id = setInterval(load, 15000);
    return () => clearInterval(id);
  }, [d.page, period]);
  function choose(q: D.Round) {
    change(q === D.current ? null : q.start);
    d.open("");
  }
  function switchSide(s: string) {
    setSide(s);
    setMode(s === "Buy" ? D.tap : D.defaultMode);
    d.clear();
  }
  function sell(q: { market: string; coin: D.Coin; start: number; shares: number }) {
    d.go("Market", q.market);
    setTimeout(() => {
      // after the market has changed, which resets the ticket
      change(q.start === D.current.start ? null : q.start);
      switchSide("Sell");
      pick(q.coin);
      setAmount(q.shares);
    });
    setTimeout(() => ticketRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }), 50);
  }
  function openMarket(key: string, c: D.Coin = D.initialCoin) {
    d.go("Market", key);
    setTimeout(() => {
      // after the market has changed, which resets the ticket
      change(null);
      switchSide("Buy");
      pick(c);
    });
  }
  return (
    <>
      <header>
        <div className="wrap header-inner">
          <a
            className="brand"
            href="/"
            aria-label="Nostrax home"
            onClick={(e) => {
              if (e.ctrlKey || e.metaKey || e.shiftKey) return;
              e.preventDefault();
              d.go("Markets");
            }}
          >
            <img src="/454.png" alt="" />
            <svg viewBox={D.logo.box} aria-hidden="true">
              <image
                href="/453.png"
                width={D.logo.width}
                height={D.logo.height}
              />
            </svg>
          </a>
          <div className="header-actions">
            <button className="plain" onClick={() => d.go("Markets")}>
              Markets
            </button>
            <button
              className="plain"
              id="help"
              onClick={() => d.open("How it works")}
            >
              How it works
            </button>
            {d.signed && (
              <button className="wallet" onClick={() => d.go("Portfolio")}>
                <span className="wallet-dot" />
                {D.money(d.profile.balance)}
              </button>
            )}
            <button
              disabled={!!d.pending}
              className="account-btn"
              onClick={() => (d.signed ? d.go("Portfolio") : d.start())}
            >
              {d.signed ? "@" + d.username : "Log in"}
            </button>
          </div>
        </div>
      </header>
      {d.page === "Portfolio" ? (
        <Portfolio
          d={d}
          sell={sell}
          rename={() => {
            setName(d.username);
            d.open("Username");
          }}
        />
      ) : d.page === "Leaderboard" ? (
        <Leaderboard d={d} period={period} setPeriod={(p) => setPeriod(p as typeof period)} />
      ) : d.page === "Markets" ? (
        <Home d={d} open={openMarket} />
      ) : (
      <main className="wrap">
        <div className="breadcrumb">
          <nav className="markets" aria-label="Markets">
            {D.menu().map((m) => (
              <button
                key={m.key}
                className={m.key === D.market.key ? "active" : ""}
                onClick={() => d.go("Market", m.key)}
              >
                {D.icons(m).map((x) => (
                  <img key={x} src={x} alt="" />
                ))}
                {m.title}
              </button>
            ))}
          </nav>
          <button className="demo-badge" onClick={() => d.go("Leaderboard")}>
            Leaderboard
          </button>
        </div>
        <div className="event-heading">
          <Pair />
          <div className="event-text">
            <h1>
              {D.market.title} {!D.isEvent() && <span className="duration">{D.duration}</span>}
            </h1>
            <p>
              {D.market.question} <span>{D.isEvent() ? "Trading until " + D.day(r.end) : D.stamp(r)}</span>
            </p>
          </div>
          <button
            className="icon-button"
            aria-label="Share market"
            onClick={() => {
              setCopy("");
              d.open("Share market");
            }}
          >
            <img src="/share.svg" alt="" />
          </button>
        </div>
        {D.maintenance && <p className="gold">{D.maintenance}</p>}
        <div className="layout">
          <section className="market-card">
            {D.isEvent() ? (
              <div className="coin-stats">
                {D.coins.map((c) => (
                  <div key={c}>
                    <div className="coin-name">{D.name(c)}</div>
                    <div className={"return " + (c === "YES" ? "gold" : "")}>
                      {r.status !== "LIVE" || D.live[c].chance === null ? D.blank : Math.round(D.live[c].chance! * 100) + "%"}
                    </div>
                    <div className="relative-label">Chance</div>
                  </div>
                ))}
                <div className="timer-stat">
                  <div className="coin-name">{r.closed ? "Result" : "Trading ends"}</div>
                  <div className="return gold">{r.winner ? D.won(r.winner) : D.day(r.end)}</div>
                  <small>{r.status === "LIVE" ? "Open" : r.closed ? "Paid out" : "Waiting for the result"}</small>
                </div>
              </div>
            ) : (
            <div className="coin-stats">
              {D.coins.map((c) => (
                <div key={c}>
                  <div className="coin-name">
                    <img src={D.icon(c)} alt="" />{" "}
                    {!D.updown() ? D.name(c) + " return" : c === "YES" ? D.pair()[0] + " change" : "Price to beat"}
                  </div>
                  <div className={"return " + (c === "YES" ? "gold" : "")}>
                    {D.updown() && c === "NO"
                      ? r.startPrice
                        ? D.money(r.startPrice)
                        : D.blank
                      : r.returns
                        ? D.pct(r.returns[c])
                        : D.blank}
                  </div>
                  <div className="relative-label">
                    {D.updown() && c === "NO"
                      ? "5-minute average"
                      : D.updown()
                        ? r.startPrice && r.returns // the average that decides, not the price of one exchange
                          ? D.money(r.startPrice * (1 + r.returns[c])) + (r.closed ? "" : " estimate")
                          : D.blank
                        : r.upcoming || r.closed || D.live[c].price === null
                          ? D.blank
                          : D.money(D.live[c].price)}
                  </div>
                </div>
              ))}
              <div className="timer-stat">
                <div className="coin-name">
                  {r.closed
                    ? "Winner"
                    : r.upcoming
                      ? "Starts"
                      : "Time remaining"}
                </div>
                <div className="return gold">
                  {r.closed
                    ? (!r.winner ? "…" : r.winner === "TIE" ? "Tie" : D.name(r.winner))
                    : r.upcoming
                      ? D.time(r.start)
                      : clock.clock}
                </div>
                <small>
                  {r.closed || r.upcoming
                    ? r.status
                    : r.status === "CLOSING"
                      ? "Closing"
                      : D.leader(r)}
                </small>
              </div>
            </div>
            )}
            <Chart key={D.market.key + r.start} r={r} />
            {!D.isEvent() && (
            <div className="round-nav">
              <div className="round-history">
                <button
                  className="round-pill"
                  onClick={() => d.open("Past rounds")}
                >
                  Past <i className="chev" />
                </button>
                <div id="history">
                  {D.past.slice(-3).map((q) => (
                    <button
                      key={q.start}
                      title={D.stamp(q)}
                      className={"history-chip " + q.winner?.toLowerCase()}
                      onClick={() => choose(q)}
                    >
                      {!q.winner ? "" : q.winner === "TIE" ? "TIE" : D.updown() ? (q.winner === "YES" ? "↑" : "↓") : D.name(q.winner)}
                    </button>
                  ))}
                </div>
              </div>
              <div className="rounds">
                {D.tabs.map((q) => (
                  <button
                    key={q.start}
                    className={"round-pill " + (shown.start === q.start ? "active" : "")}
                    onClick={() => choose(q)}
                  >
                    {q === D.current && clock.left > D.zero && (
                      <i className="live" />
                    )}
                    {D.time(q.start)}
                  </button>
                ))}
              </div>
              <button
                className="round-pill"
                onClick={() => d.open("More rounds")}
              >
                More <i className="chev" />
              </button>
            </div>
            )}
            <div className="market-status">
              <div>
                <span>Trading volume</span>
                <strong>{D.money(r.volume)}</strong>
              </div>
              <div>
                <span>{D.isEvent() ? "Result from" : "Round duration"}</span>
                <strong>{D.isEvent() ? "Predict.fun" : D.lengthLabel}</strong>
              </div>
              <div>
                <span>Trading fee</span>
                <strong>{D.feeLabel}</strong>
              </div>
            </div>
          </section>
          <aside ref={ticketRef} className="trade-card">
            <div className="ticket-market">
              <div className="pair mini-pair">
                {D.icons().map((x) => (
                  <img key={x} src={x} alt="" />
                ))}
              </div>
              <div>
                <strong>
                  {D.market.title}{D.isEvent() ? "" : " · " + D.duration}
                </strong>
                <small>{D.isEvent() ? "Until " + D.day(r.end) : D.stamp(r)}</small>
              </div>
            </div>
            {r.closed ? (
              <div className="result">
                <h3>{D.isEvent() ? "Market finished" : "Round finished"}</h3>
                <h2 className="gold">
                  {!r.winner
                    ? "Checking the result…"
                    : r.winner === "TIE"
                      ? "Tie"
                      : D.isEvent()
                        ? D.won(r.winner)
                        : D.updown()
                        ? D.name(r.winner) + " is right"
                        : D.name(r.winner) + " wins"}
                </h2>
                {!D.isEvent() && D.lines(false).map((c) => (
                  <p key={c}>
                    {D.updown() ? D.pair()[0] : D.name(c)} {r.returns ? D.pct(r.returns[c]) : D.blank}
                  </p>
                ))}
                {d.signed && r.profit !== null && (
                  <p>Your result · {D.money(r.profit)}</p>
                )}
                {r.winner && (
                  <p>
                    <a
                      href={`/api/rounds/${r.id}/proof`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {D.isEvent() ? "View the saved result" : "View oracle prices"}
                    </a>
                  </p>
                )}
                {r.resultTx && (
                  <p>
                    <a href={D.txLink(r.resultTx)} target="_blank" rel="noreferrer">
                      View the decision on Stellar
                    </a>
                  </p>
                )}
                {!D.isEvent() && (
                  <button className="trade-button" onClick={() => choose(D.current)}>
                    Current round
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="trade-head">
                  <div className="trade-tabs">
                    {D.sides.map((s) => (
                      <button
                        key={s}
                        className={side === s ? "selected" : ""}
                        onClick={() => switchSide(s)}
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                  <label className="select-wrap">
                    <select
                      aria-label="Trade mode"
                      value={mode}
                      onChange={(e) => {
                        setMode(e.target.value);
                        d.clear();
                      }}
                    >
                      {D.modes
                        .filter((m) => !sale || m === D.defaultMode)
                        .map((m) => (
                          <option key={m}>{m}</option>
                        ))}
                    </select>
                  </label>
                </div>
                <div className="outcomes">
                  {D.coins.map((c) => {
                    const price = D.quote(c, side);
                    return (
                      <button
                        key={c}
                        className={"outcome " + (coin === c ? "active" : "")}
                        onClick={() => {
                          pick(c);
                          d.clear();
                        }}
                      >
                        <span>{D.outcome(c)}</span>
                        <strong>
                          {price && !r.upcoming ? D.cents(price) : D.blank}
                        </strong>
                      </button>
                    );
                  })}
                </div>
                {!d.signed ? (
                  <div>
                    <button
                      className="trade-button"
                      disabled={!!d.pending}
                      onClick={d.start}
                    >
                      Create account to trade
                    </button>
                  </div>
                ) : mode === D.tap ? (
                  <div id="quickPanel">
                    <div className="field">
                      <b>{D.tap} buy</b>
                      <span>
                        {D.live[coin].chance === null
                          ? D.blank
                          : Math.round(D.live[coin].chance! * 100) + "% chance"}
                      </span>
                    </div>
                    <p className="quick-hint">
                      Tap an amount to buy immediately. The price can move by up to
                      1¢ while your order is on its way.
                    </p>
                    <div className="quick-buttons">
                      {D.presets.map((n) => {
                        const a = d.ticketFor(coin, side, mode, n, limit);
                        return (
                          <button
                            disabled={disabled || !!a.error}
                            key={n}
                            onClick={() => d.submit(a)}
                          >
                            <b>${n}</b>
                            <small>
                              {a.price
                                ? "To win " + D.money(a.shares)
                                : D.blank}
                            </small>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div id="manualPanel">
                    {manual && (
                      <div className="field">
                        <label htmlFor="limitPrice">Limit price (¢)</label>
                        <input
                          id="limitPrice"
                          type="number"
                          min={D.unit}
                          max={D.maxLimit}
                          value={limit || ""}
                          onChange={(e) => {
                            setLimit(+e.target.value);
                            d.clear();
                          }}
                        />
                      </div>
                    )}
                    <div className="field">
                      <label htmlFor="amount">
                        {sale || manual ? "Shares" : "Amount"}
                      </label>
                      <span>
                        {sale
                          ? D.count(d.profile.positions[coin]) + " shares"
                          : D.money(d.profile.balance)}{" "}
                        available
                      </span>
                    </div>
                    <div className="amount-box">
                      <input
                        id="amount"
                        type="number"
                        min={D.zero}
                        value={amount || ""}
                        onChange={(e) => {
                          setAmount(+e.target.value);
                          d.clear();
                        }}
                      />
                      <span>{sale || manual ? "Shares" : "USD"}</span>
                    </div>
                    <div className="presets">
                      {D.presets.map((p) => (
                        <button
                          key={p}
                          onClick={() => {
                            setAmount(p);
                            d.clear();
                          }}
                        >
                          {sale || manual ? "" : "$"}
                          {p}
                        </button>
                      ))}
                      {sale && (
                        <button
                          disabled={!d.profile.positions[coin]}
                          onClick={() => {
                            setAmount(d.profile.positions[coin]);
                            d.clear();
                          }}
                        >
                          Max
                        </button>
                      )}
                    </div>
                    <div className="trade-summary">
                      <div>
                        Shares<strong>{D.formatted(t.shares)}</strong>
                      </div>
                      <div>
                        Price
                        <strong>{t.price ? D.cents(t.price) : D.blank}</strong>
                      </div>
                      {t.fee > D.zero && (
                        <div>
                          Fee<strong>{D.money(t.fee)}</strong>
                        </div>
                      )}
                      <div className="total-line">
                        {sale ? "Proceeds" : "Total cost"}
                        <strong>{D.money(t.total)}</strong>
                      </div>
                      {!sale && (
                        <div>
                          To win
                          <strong className="gold">{D.money(t.shares)}</strong>
                        </div>
                      )}
                    </div>
                    <button
                      className="trade-button"
                      disabled={disabled || !!t.error}
                      onClick={() => d.submit(t)}
                    >
                      {manual ? "Place limit order" : side + " " + D.name(coin)}
                    </button>
                  </div>
                )}
                <div className="trade-feedback" role="status">
                  {r.block ||
                    (mode !== D.tap
                      ? d.signed
                        ? t.error
                        : ""
                      : D.book[coin].asks.length
                        ? ""
                        : "No offers right now")}
                </div>
              </>
            )}
            {!d.screen && <Feedback d={d} />}
            <p className="legal">{D.disclaimer}</p>
          </aside>
          <Details r={r} coin={coin} />
          <aside className="protocol">
            <img src="/XLM.png" alt="" />
            <div>
              <b>Built on Stellar</b>
              <p>Prophecy, powered by the crowd.</p>
              {D.contract && (
                <p>
                  <a
                    href={`https://stellar.expert/explorer/testnet/contract/${D.contract}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    View the smart contract
                  </a>
                </p>
              )}
            </div>
          </aside>
        </div>
        <footer>
          <span>© Nostrax</span>
          <button onClick={() => d.go("Leaderboard")}>Leaderboard</button>
        </footer>
      </main>
      )}
      <dialog
        ref={dialog}
        onCancel={(e) => {
          e.preventDefault();
          d.open("");
        }}
      >
        <div className="dialog-head">
          <h3>{d.screen}</h3>
          <button
            aria-label="Close"
            disabled={!!d.pending}
            onClick={() => d.open("")}
          >
            ×
          </button>
        </div>
        {d.screen === "How it works" && d.page !== "Market" && (
          <>
            <p>Every market is a question with two sides. The price of a side is its chance: 62¢ means about 62%. A winning share pays $1, a losing one pays nothing. You can sell before the end.</p>
            <p>Crypto: a new round starts every five minutes. The contract on Stellar decides it itself from the prices of the Reflector oracle.</p>
            <p>Sports and politics: {D.eventNote}</p>
            <p>{D.disclaimer}</p>
          </>
        )}
        {d.screen === "How it works" && d.page === "Market" && (
          <>
            <p>{D.market.rule}</p>
            <p>{D.isEvent() ? D.eventNote : D.closingMessage}</p>
            <p>{D.disclaimer}</p>
          </>
        )}
        {d.screen === "Share market" && (
          <button
            className="trade-button"
            onClick={() =>
              D.share()
                .then(() => setCopy("Link copied"))
                .catch(() => setCopy("Could not copy link"))
            }
          >
            {copy || "Copy market link"}
          </button>
        )}
        {(d.screen === "Past rounds" || d.screen === "More rounds") &&
          (d.screen === "Past rounds" ? [...D.past].reverse() : D.future).map((q) => (
            <button
              className="round-pill"
              key={q.start}
              onClick={() => choose(q)}
            >
              {D.stamp(q)} · {q.winner ? D.won(q.winner) : D.statusOf(q)}
            </button>
          ))}
        {d.screen === "Username" && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              d.signed ? d.rename(name) : d.finish(name);
            }}
          >
            <p>
              {d.signed
                ? "Choose a new username. You can change it once a day."
                : "Your username. Keep it, or type your own."}
            </p>
            <input
              aria-label="Username"
              id="username"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                d.clear();
              }}
              placeholder={D.usernameHint}
            />
            <p>
              {D.usernameHint} ·{" "}
              <button
                type="button"
                className="another"
                onClick={() => {
                  d.clear();
                  D.suggestName().then(setName);
                }}
              >
                Another name
              </button>
            </p>
            <button className="trade-button" disabled={!!d.pending}>
              {d.signed ? "Save" : "Continue"}
            </button>
          </form>
        )}
        {d.screen === "Account setup" && (
          <>
            {D.steps.map((s, i) => (
              <p key={s}>
                <b className="gold">
                  {i <= D.steps.indexOf(d.step) ? "✓" : "○"}
                </b>{" "}
                {s}
              </p>
            ))}
            <p>{D.disclaimer}</p>
            <button
              disabled={!!d.pending}
              className="trade-button"
              onClick={() => (d.step === D.readyStep ? d.open("") : d.again())}
            >
              {d.pending
                ? "Please wait…"
                : d.step === D.readyStep
                  ? "Go to market"
                  : "Try again"}
            </button>
          </>
        )}
        {d.screen && <Feedback d={d} />}
      </dialog>
      {D.appId && !testLogin && (
        <Suspense fallback={null}>
          <Privy appId={D.appId} />
        </Suspense>
      )}
    </>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
testLogin?.(setAuth);
