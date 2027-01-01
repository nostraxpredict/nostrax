import { createRoot } from "react-dom/client";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import * as D from "./data";
import { Browse } from "./Home";
import { Game, MarketPage, Sports } from "./Market";
import { Feedback, Leaderboard } from "./Pages";
import { MoveMoney } from "./Money";
import { Portfolio } from "./Portfolio";
import { Footer, Header } from "./Shell";
import { useTicket } from "./Ticket";
import { setAuth } from "./auth";
import "./base.css";
import "./style.css";
import "./account.css";

const Privy = lazy(() => import("./privy"));
// Automatic page tests bring their own login. It gives no rights: the server checks every login itself.
const testLogin = (globalThis as { __nostraxTestLogin?: (set: typeof setAuth) => void }).__nostraxTestLogin;

function App() {
  const d = D.useDemo(),
    t = useTicket(d);
  D.useDemoClock();
  const [round, change] = useState<number | null>(null),
    [query, setQuery] = useState(""),
    [period, setPeriod] = useState(D.firstPeriod),
    [name, setName] = useState(""),
    [sheet, showSheet] = useState(false); // phones: the ticket of a market page
  const dialog = useRef<HTMLDialogElement>(null);
  const shown = D.roundAt(round),
    r = D.viewRound(shown),
    onMarket = d.page === "Market" || d.page === "Sports";
  D.useChart(shown);
  useEffect(() => {
    if (d.screen === "Username") D.suggestName().then((v) => setName((old) => old || v));
    if (d.screen) dialog.current?.showModal();
    else dialog.current?.close();
  }, [d.screen]);
  useEffect(() => change(null), [D.market.key]);
  useEffect(() => {
    if (d.page !== "Market") showSheet(false);
  }, [d.page]);
  useEffect(() => {
    const close = (e: Event) => (e.type === "popstate" || (e as KeyboardEvent).key === "Escape") && showSheet(false);
    addEventListener("popstate", close);
    addEventListener("keydown", close);
    return () => (removeEventListener("popstate", close), removeEventListener("keydown", close));
  }, []);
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
  function openMarket(key: string, side?: D.Coin) {
    setQuery("");
    d.go("Market", key);
    setTimeout(() => {
      // after the market has changed, which resets the ticket
      change(null);
      t.turn("Buy");
      t.pick(side ?? D.initialCoin);
      showSheet(!!side);
    });
  }
  function sell(q: { market: string; coin: D.Coin; start: number; shares: number }) {
    d.go("Market", q.market);
    setTimeout(() => {
      change(q.start === D.current.start ? null : q.start);
      t.turn("Sell");
      t.pick(q.coin);
      t.setAmount(q.shares);
      showSheet(true);
    });
    setTimeout(() => {
      const button = document.querySelector<HTMLElement>(".openBet"); // on phones the ticket of a game is closed
      if (button?.offsetParent) button.click();
      else document.querySelector(".trade-card")?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 80);
  }
  const market = { d, r, t, open: openMarket, choose };
  return (
    <>
      <div className="ui shell">
        <Header d={d} open={openMarket} query={query} setQuery={setQuery} />
      </div>
      {d.page === "Portfolio" ? (
        <div className="keep">
          <Portfolio
            d={d}
            sell={sell}
            rename={() => {
              setName(d.username);
              d.open("Username");
            }}
          />
        </div>
      ) : d.page === "Leaderboard" ? (
        <div className="keep">
          <Leaderboard d={d} period={period} setPeriod={(p) => setPeriod(p as typeof period)} />
        </div>
      ) : (
        <div className="ui">
          {d.page === "Sports" ? (
            <Sports {...market} />
          ) : d.page !== "Market" ? (
            <Browse key={d.page} d={d} open={openMarket} query={query} clear={() => setQuery("")} />
          ) : D.isGame() ? (
            <Game key={D.market.key} {...market} />
          ) : (
            <MarketPage key={D.isQuestion(D.market) ? D.market.set!.key : D.market.key} {...market} sheet={sheet} showSheet={showSheet} />
          )}
        </div>
      )}
      <div className="ui">
        <Footer d={d} />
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
          {d.screen === "How it works" && !onMarket && (
            <>
              <p>Every market is a question with two sides. The price of a side is its chance: 62¢ means about 62%. A winning share pays $1, a losing one pays nothing. You can sell before the end.</p>
              <p>Crypto: rounds of five minutes, one hour or one day, one after the other. The contract on Stellar decides it itself from the prices of the Reflector oracle.</p>
              <p>Sports and politics: {D.eventNote}</p>
              <p>{D.disclaimer}</p>
            </>
          )}
          {d.screen === "How it works" && onMarket && (
            <>
              <p>{D.market.rule}</p>
              <p>{D.isEvent() ? D.eventNote : D.closingMessage()}</p>
              <p>{D.disclaimer}</p>
            </>
          )}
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
              <button className="primary wide" disabled={!!d.pending}>
                {d.signed ? "Save" : "Continue"}
              </button>
            </form>
          )}
          {(d.screen === D.addMoney || d.screen === D.takeMoney) && <MoveMoney key={d.screen} d={d} add={d.screen === D.addMoney} />}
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
                className="primary wide"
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
      </div>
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
