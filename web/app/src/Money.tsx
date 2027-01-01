import { useState } from "react";
import * as D from "./data";

/** Dollars between the user's own wallet and the trading balance. */
export function MoveMoney({ d, add }: { d: D.Demo; add: boolean }) {
  const [text, set] = useState(""),
    [done, finished] = useState(false);
  const f = D.funds,
    most = f ? (add ? f.wallet : f.free) : 0,
    value = Number(text),
    bad = !text ? "" : !/^\d+(\.\d{1,7})?$/.test(text) ? "Enter an amount like 25 or 25.50." : value < 0.01 ? "The smallest amount is $0.01." : value > most ? (add ? "There is not that much in your wallet." : "That much is not free right now.") : "";
  if (done && !d.pending && d.notice)
    return (
      <button className="primary wide" onClick={() => d.open("")}>
        Done
      </button>
    );
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        if (d.pending || bad || !text) return;
        finished(false);
        await (add ? d.deposit(text) : d.withdraw(text));
        finished(true);
      }}
    >
      <div className="moveFrom">
        <span className={add ? "" : "to"}>
          <small>In your wallet</small>
          <b>{f ? D.money(f.wallet) : D.blank}</b>
        </span>
        <i aria-hidden="true">{add ? "→" : "←"}</i>
        <span>
          <small>Trading balance</small>
          <b>{D.money(d.profile.balance)}</b>
        </span>
      </div>
      <div className="moveAmount">
        <span>$</span>
        <input
          id="moveAmount"
          aria-label="Amount in dollars"
          inputMode="decimal"
          autoComplete="off"
          placeholder="0"
          value={text}
          disabled={!!d.pending}
          onChange={(e) => {
            set(e.target.value.replace(",", ".").replace(/[^\d.]/g, ""));
            d.clear();
          }}
        />
        <button type="button" disabled={!!d.pending || most < 0.01} onClick={() => set(D.floorCents(most))}>
          Max
        </button>
      </div>
      {bad && (
        <p className="red" role="alert">
          {bad}
        </p>
      )}
      <p>
        {add
          ? most < 0.01
            ? "Your wallet holds no test dollars. Send some to your Stellar address first (copy it on the portfolio page)."
            : "You can trade with it right away. We pay the network fee."
          : "It takes about 45 seconds: the contract waits 30 seconds so that trades on their way can finish. Money in open orders cannot be withdrawn. We pay the network fee."}
      </p>
      <button className="primary wide" disabled={!!d.pending || !text || !!bad}>
        {add ? "Deposit" : "Withdraw to wallet"}
      </button>
    </form>
  );
}
