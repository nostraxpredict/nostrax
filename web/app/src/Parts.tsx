import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Bookmark, Landmark, Trophy } from "lucide-react";
import * as D from "./data";
import { quiet, team } from "./teams";

export type Open = (key: string, coin?: D.Coin) => void;
/** the i-th side of a game: short name, full name and colours */
const plainSide = (m: D.Market, i: number) => team(m.line === undefined ? m.names[i]! : D.teamNames(m)[i]!, D.teamNames(m)[i], (m.league ?? "NBA") === "NBA");
export const sideOf = (m: D.Market, i: number) => {
  const t = plainSide(m, i),
    at = quiet.indexOf(t.color);
  // two teams with the same calm colour: the second one gets the next colour
  return i && at >= 0 && plainSide(m, 0).color === t.color ? { ...t, color: quiet[(at + 1) % quiet.length]! } : t;
};
const light = (hex: string) => [1, 3, 5].reduce((n, k, i) => n + parseInt(hex.slice(k, k + 2), 16) * [0.3, 0.59, 0.11][i]!, 0);
/** the colour of a team's button: its second colour if the first is nearly black or already taken by the other team */
const buttonColor = (m: D.Market, i: number) => {
  const t = sideOf(m, i);
  return light(t.color) < 40 || (i && sideOf(m, 0).color === t.color) ? t.edge : t.color;
};
export function Badge({ m, i, big }: { m: D.Market; i: number; big?: boolean }) {
  const t = sideOf(m, i);
  return (
    <span className={"badge " + (big ? "big" : "")} style={{ background: t.color, borderColor: t.edge }} aria-hidden="true">
      {t.code}
    </span>
  );
}
/** the picture of a market: its coins, its teams or a building for politics */
export function Mark({ m, className = "" }: { m: D.Market; className?: string }) {
  if (D.isGame(m))
    return (
      <span className={"mark pairMarks " + className}>
        <Badge m={m} i={0} />
        <Badge m={m} i={1} />
      </span>
    );
  if (D.isEvent(m))
    return (
      <span className={"mark round " + className}>
        {m.group === "sports" ? <Trophy size={18} /> : <Landmark size={18} />}
      </span>
    );
  return (
    <span className={"mark coins " + className}>
      {D.icons(m).map((x) => (
        <img key={x} src={x} alt="" />
      ))}
    </span>
  );
}
export function Save({ m }: { m: D.Market }) {
  const on = D.isSaved(m.key);
  return (
    <button className={"save " + (on ? "gold" : "muted")} aria-label={on ? "Remove from watchlist" : "Add to watchlist"} title="Watchlist" onClick={() => D.toggleSaved(m.key)}>
      <Bookmark size={17} fill={on ? "currentColor" : "none"} />
    </button>
  );
}
export function Tabs<T extends string>({ tabs, value, set }: { tabs: readonly T[]; value: T; set: (t: T) => void }) {
  return (
    <div className="tabs">
      {tabs.map((x) => (
        <button key={x} aria-pressed={value === x} onClick={() => set(x)}>
          {x}
        </button>
      ))}
    </div>
  );
}
/** A small menu. It lies above everything, so that a bar that scrolls sideways cannot cut it off. */
export function Menu({ label, title, className = "", items }: { label: ReactNode; title: string; className?: string; items: { key: string; text: ReactNode; on: () => void }[] }) {
  const [at, open] = useState<{ top: number; left?: number; right?: number } | null>(null),
    box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!at) return;
    const close = (e: Event) => {
      if (e.type === "keydown" ? (e as KeyboardEvent).key === "Escape" : e.type === "scroll" ? !box.current?.contains(e.target as Node) : !box.current?.contains(e.target as Node)) open(null);
    };
    const kinds = ["pointerdown", "keydown", "scroll", "resize"];
    kinds.forEach((k) => addEventListener(k, close, true));
    return () => kinds.forEach((k) => removeEventListener(k, close, true));
  }, [at]);
  return (
    <span className="menuBox" ref={box}>
      <button
        className={className}
        aria-label={title}
        title={title}
        aria-haspopup="menu"
        aria-expanded={!!at}
        onClick={(e) => {
          const b = e.currentTarget.getBoundingClientRect();
          open(at ? null : b.left > innerWidth / 2 ? { top: b.bottom + 8, right: Math.max(8, document.documentElement.clientWidth - b.right) } : { top: b.bottom + 8, left: b.left });
        }}
      >
        {label}
      </button>
      {at && (
        <span className="menu" role="menu" style={{ ...at, maxHeight: `calc(100dvh - ${Math.round(at.top) + 12}px)` }}>
          {items.map((x) => (
            <button
              key={x.key}
              role="menuitem"
              onClick={() => {
                open(null);
                x.on();
              }}
            >
              {x.text}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}
const coinColor: Record<string, string> = { BTC: "#f7931a", SOL: "#9945ff" };
/** the two sides of a market on a card: only the names, in green and red or in the colours of the two teams; the price shows under the mouse */
export function CardActions({ m, open }: { m: D.Market; open: Open }) {
  const c = D.cardOf(m),
    names = D.labels(m),
    twoSides = !D.isGame(m) && (D.isEvent(m) || D.updown(m));
  return (
    <div className="actions">
      {D.coins.map((s, i) => {
        const price = c && !c.closing && c.ask[s] !== null ? D.cents(c.ask[s]!) : D.blank;
        return (
          <button
            key={s}
            className={"outcome " + (twoSides ? (i ? "no" : "yes") : "side")}
            style={twoSides ? undefined : ({ "--side": D.isGame(m) ? buttonColor(m, i) : coinColor[D.pair(m)[i]!] } as CSSProperties)}
            aria-label={names[i] + " " + price}
            onClick={() => open(m.key, s)}
          >
            <span>{names[i]}</span>
            <strong>{price}</strong>
          </button>
        );
      })}
    </div>
  );
}
/** "● Live · Q3", "Final" */
export const GameLabel = ({ g }: { g: { live: boolean; label: string } }) => (
  <span className={"gameLabel" + (g.live ? " on" : "")}>
    {g.live && "● "}
    {g.label}
  </span>
);
export function Title({ m, open, children }: { m: D.Market; open: Open; children?: ReactNode }) {
  return (
    <a
      href={D.pathOf(m.key)}
      onClick={(e) => {
        if (e.ctrlKey || e.metaKey || e.shiftKey) return;
        e.preventDefault();
        open(m.key);
      }}
    >
      {children ?? m.title}
    </a>
  );
}
export const volumeOf = (n: number) => "$" + n.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: n < 1000 ? 0 : 1 });
export const percentOf = (v: number | null | undefined) => (v == null ? D.blank : Math.round(v * 100) + "%");
/** "5 min", "Premier League" or "Politics" */
export const kindOf = (m: D.Market) => (m.group === "sports" ? (m.league ?? "NBA") + (D.isGame(m) ? (m.line === undefined ? " · Moneyline" : " · Spread") : "") : m.group === "politics" ? "Politics" : D.icons(m).length > 1 ? "Crypto · " + D.duration(m) : D.pair(m)[0] + " · " + D.duration(m));
/** the two buttons of one market in a list of markets that belong together; `flip` = the second side first, so that the same team stays in the same column */
export function Choice({ m, open, chosen, flip }: { m: D.Market; open: Open; chosen?: D.Coin | null; flip?: boolean }) {
  const c = D.cardOf(m),
    // dates and names of a politics question: green Yes, red No; the price replaces the word under the mouse
    plain = m.group === "politics" && m.names[0] === "Yes";
  return (
    <span className={"choice" + (plain ? " yn" : "")}>
      {(flip ? ([1, 0] as const) : ([0, 1] as const)).map((i) => {
        const s = D.coins[i]!,
          price = c && !c.closing && c.ask[s] !== null ? D.cents(c.ask[s]!) : D.blank;
        return (
          <button key={s} className={"odd " + (plain ? (i ? "no " : "yes ") : "") + (chosen === s ? "chosen" : "")} aria-label={plain ? m.names[i] + " " + price : undefined} disabled={!c || c.closing} onClick={() => open(m.key, s)}>
            <span>{m.line === undefined ? (D.isGame(m) ? sideOf(m, i).code : m.names[i]) : sideOf(m, i).code + " " + m.names[i]!.split(" ").at(-1)}</span> <b>{price}</b>
          </button>
        );
      })}
    </span>
  );
}
