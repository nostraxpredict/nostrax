import { useEffect, useState, type CSSProperties } from "react";
import { Pencil } from "lucide-react";
import * as D from "./data";
import { Tabs } from "./Parts";
import { Feedback } from "./Pages";

/** phones: the ticket is a sheet that slides up, with one large amount; 1-Tap stays in its menu */
export const isPhone = () => innerWidth <= 900;
const buyMode = () => (isPhone() ? D.defaultMode : D.tap);
/** What is typed into the ticket. It belongs to the open market and starts fresh when another one is opened. */
export function useTicket(d: D.Demo) {
  const [coin, pick] = useState<D.Coin>(D.initialCoin),
    [side, setSide] = useState("Buy"),
    [mode, setMode] = useState(buyMode),
    [amount, setAmount] = useState(D.initialAmount),
    [limit, setLimit] = useState(D.initialLimit);
  useEffect(() => pick(D.initialCoin), [D.market.key]);
  const turn = (s: string) => {
    setSide(s);
    setMode(s === "Buy" ? buyMode() : D.defaultMode);
    d.clear();
  };
  return { coin, pick, side, turn, mode, setMode, amount, setAmount, limit, setLimit };
}
export type TicketState = ReturnType<typeof useTicket>;

function OneTap({ d, r, t }: { d: D.Demo; r: D.View; t: TicketState }) {
  const [draft, edit] = useState<string[] | null>(null);
  const valid = !!draft && draft.every((v, i) => Number.isInteger(+v) && +v >= 2 && +v <= 1000 && (!i || +v > +draft[i - 1]!));
  return (
    <div className="tap" id="quickPanel">
      <div className="between">
        <b>One-tap buy</b>
        <button className="muted edit" onClick={() => edit(draft ? null : D.tapAmounts().map(String))}>
          <Pencil size={14} /> Edit
        </button>
      </div>
      {draft ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!valid) return;
            D.setTaps(draft.map(Number));
            edit(null);
          }}
        >
          <div className="taprow">
            {draft.map((v, i) => (
              <input key={i} aria-label={"Amount " + (i + 1)} type="number" min="2" max="1000" value={v} onChange={(e) => edit(draft.map((x, j) => (i === j ? e.target.value : x)))} />
            ))}
          </div>
          <small>Three whole dollar amounts from $2 to $1,000, the smallest first.</small>
          <button className="primary wide" disabled={!valid}>
            Save amounts
          </button>
        </form>
      ) : (
        <>
          <small>
            Tap an amount to buy <b>{D.name(t.coin)}</b> immediately. The price can move by up to 1¢ while your order is on its way.
          </small>
          <div className="taprow quick-buttons">
            {D.tapAmounts().map((v) => {
              const a = d.ticketFor(t.coin, "Buy", t.mode, v, t.limit);
              return (
                <button key={v} disabled={!!r.block || !!d.pending || !!a.error} title={a.error} onClick={() => d.submit(a)}>
                  <b>${v}</b>
                  <small>{a.price ? "Win " + D.money(a.shares) : D.blank}</small>
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
export function Ticket({ d, r, t }: { d: D.Demo; r: D.View; t: TicketState }) {
  const { coin, mode, amount } = t,
    sale = t.side === "Sell",
    limited = mode === "Limit",
    own = d.profile.positions[coin];
  const a = d.ticketFor(coin, t.side, mode, amount, t.limit);
  const answer = D.outcome(coin);
  const more = [...(sale || limited ? [1, 10, 25, 100] : [1, 5, 10, 100])];
  return (
    <section className="panel ticket trade-card">
      <div className="between divider trade-tabs">
        <Tabs tabs={["Buy", "Sell"] as const} value={t.side as "Buy"} set={t.turn} />
        <label className="select-wrap">
          <select
            aria-label="Order type"
            value={mode}
            onChange={(e) => {
              t.setMode(e.target.value);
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
      <div className="actions outcomes">
        {D.coins.map((c) => {
          const price = D.quote(c, t.side);
          return (
            <button
              key={c}
              aria-pressed={coin === c}
              className={"outcome " + (coin === c ? "active" : "")}
              onClick={() => {
                t.pick(c);
                d.clear();
              }}
            >
              {D.name(c)} <strong>{price && !r.upcoming ? D.cents(price) : D.blank}</strong>
            </button>
          );
        })}
      </div>
      {!d.signed ? (
        <button className="primary wide" disabled={!!d.pending} onClick={d.start}>
          Create account to trade
        </button>
      ) : mode === D.tap ? (
        <OneTap d={d} r={r} t={t} />
      ) : (
        <div id="manualPanel">
          {limited && (
            <label className="between">
              Limit price (¢)
              <input
                id="limitPrice"
                type="number"
                min={D.unit}
                max={D.maxLimit}
                value={t.limit || ""}
                onChange={(e) => {
                  t.setLimit(+e.target.value);
                  d.clear();
                }}
              />
            </label>
          )}
          <label className="between">
            <span>
              {sale || limited ? "Shares" : "Amount"}
              <small>{sale ? D.count(own) + " shares available" : D.money(d.profile.balance) + " available"}</small>
            </span>
            {!sale && !limited && !!amount && <b className="dollar">$</b>}
            <input
              id="amount"
              type="number"
              inputMode="decimal"
              style={{ "--signs": Math.max(amount ? 1 : 2, String(amount || "").length) } as CSSProperties}
              min={D.zero}
              step="any"
              placeholder={sale || limited ? "0" : "$0"}
              value={amount || ""}
              onChange={(e) => {
                t.setAmount(+e.target.value);
                d.clear();
              }}
            />
          </label>
          <div className="increments">
            {more.map((v) => (
              <button
                key={v}
                className="chip"
                onClick={() => {
                  t.setAmount(Math.round((amount + v) * 100) / 100);
                  d.clear();
                }}
              >
                +{sale || limited ? "" : "$"}
                {v}
              </button>
            ))}
            {!limited && (
              <button
                className="chip"
                disabled={sale ? !own : !d.profile.balance}
                onClick={() => {
                  t.setAmount(sale ? own : Math.floor(d.profile.balance * 100) / 100);
                  d.clear();
                }}
              >
                Max
              </button>
            )}
          </div>
          <div className="summary">
            <div className="between">
              Shares<b>{D.formatted(a.shares)}</b>
            </div>
            <div className="between">
              {limited ? "Limit" : "Average price"}
              <b>{a.price ? D.cents(a.price) : D.blank}</b>
            </div>
            {a.fee > D.zero && (
              <div className="between">
                Fee<b>{D.money(a.fee)}</b>
              </div>
            )}
            <div className="between">
              {sale ? "You receive" : "Total cost"}
              <b>{D.money(a.total)}</b>
            </div>
            {!sale && (
              <div className="between">
                To win<b className="gold">{D.money(a.shares)}</b>
              </div>
            )}
          </div>
          <button className="primary wide trade-button" disabled={!!r.block || !!d.pending || !!a.error} onClick={() => d.submit(a)}>
            {limited ? "Place limit order" : t.side + " " + D.name(coin)}
          </button>
        </div>
      )}
      {!!r.event?.hold && !r.block && <p className="holdNote">The game is on: an order that trades at once waits {r.event.hold / 1000} seconds. If the price moves away in that time, nothing is bought.</p>}
      <div className="trade-feedback" role="status">
        {r.block || (mode !== D.tap ? (d.signed ? a.error : "") : D.book[coin].asks.length ? "" : "No offers right now")}
      </div>
      {!d.screen && <Feedback d={d} />}
      {d.signed && mode === D.tap && (
        <div className="between cashline">
          <small>Available cash</small>
          <b>{D.money(d.profile.balance)}</b>
        </div>
      )}
      {d.signed && !sale && (
        <button className="tapmode" onClick={() => t.setMode(mode === D.tap ? D.defaultMode : D.tap)}>
          {mode === D.tap ? "Switch to standard buy" : "Switch to 1-Tap"}
        </button>
      )}
      {own > 0 && (
        <div className="summary between">
          You own
          <b>
            {D.count(own)} {answer}
          </b>
        </div>
      )}
      <small className="legal">{D.disclaimer}</small>
    </section>
  );
}
