import { useEffect, useRef, useState, type ReactNode } from "react";
import { Bookmark, Landmark } from "lucide-react";
import * as D from "./data";
import { team } from "./teams";

export type Open = (key: string, coin?: D.Coin) => void;
export function Badge({ label, name, big }: { label: string; name?: string; big?: boolean }) {
  const t = team(label, name);
  return (
    <span className={"badge " + (big ? "big" : "")} style={{ background: t.color, borderColor: t.edge }} aria-hidden="true">
      {t.code}
    </span>
  );
}
/** the picture of a market: its coins, its teams or a building for politics */
export function Mark({ m, className = "" }: { m: D.Market; className?: string }) {
  if (m.group === "sports")
    return (
      <span className={"mark pairMarks " + className}>
        <Badge label={m.names[0]} />
        <Badge label={m.names[1]} />
      </span>
    );
  if (D.isEvent(m))
    return (
      <span className={"mark round " + className}>
        <Landmark size={18} />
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
/** the two sides of a market with the price to buy them */
export function Actions({ m, open }: { m: D.Market; open: Open }) {
  const c = D.cardOf(m),
    names = m.group === "sports" ? D.teamNames(m) : m.names;
  return (
    <div className="actions">
      {D.coins.map((s, i) => (
        <button key={s} className="outcome" onClick={() => open(m.key, s)}>
          {D.isEvent(m) || !D.updown(m) ? "" : i ? "↘ " : "↗ "}
          {names[i]} <strong>{c && !c.closing && c.ask[s] !== null ? D.cents(c.ask[s]!) : D.blank}</strong>
        </button>
      ))}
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
export const percentOf = (v: number | null | undefined) => (v == null ? D.blank : Math.round(v * 100) + "%");
/** "5 min", "NBA" or "Politics" */
export const kindOf = (m: D.Market) => (m.group === "sports" ? "NBA · Moneyline" : m.group === "politics" ? "Politics" : D.icons(m).length > 1 ? "Crypto · 5 min" : D.pair(m)[0] + " · 5 min");
