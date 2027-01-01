import { useEffect, useRef, useState } from "react";
import { House, Info, Menu as Lines, Search, TrendingUp, Trophy, Wallet, ChevronDown } from "lucide-react";
import * as D from "./data";
import { Mark, Menu, kindOf, type Open } from "./Parts";

type Props = { d: D.Demo; open: Open; query: string; setQuery: (q: string) => void };
const tabs: [D.PageName, string][] = [
  ["Markets", "Trending"],
  ["Crypto", "Cryptocurrency"],
  ["Sports", "Sports"],
  ["Politics", "Politics"],
];
/** the tab a page belongs to */
const tabOf = (p: D.PageName): D.PageName => (p !== "Market" ? p : D.market.group === "sports" ? "Sports" : D.market.group === "politics" ? "Politics" : "Crypto");
export function Header({ d, open, query, setQuery }: Props) {
  const [text, type] = useState(query),
    [focus, look] = useState(false),
    box = useRef<HTMLInputElement>(null);
  useEffect(() => type(query), [query]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.target instanceof HTMLInputElement || document.querySelector("dialog[open]")) return;
      e.preventDefault();
      box.current?.focus();
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, []);
  const found = D.leads(D.menu()).filter((m) => [...D.words(m), ...(D.isEvent(m) ? [] : [m.title, m.question, ...m.names]), ...D.pair(m), kindOf(m)].join(" ").toLowerCase().includes(text.toLowerCase().trim()));
  const go = (p: D.PageName) => {
    setQuery("");
    d.go(p);
  };
  const items = (list: [string, () => void][]) => list.map(([text, on]) => ({ key: text, text, on }));
  const pages: [string, () => void][] = [
    ["Portfolio", () => go("Portfolio")],
    ["Leaderboard", () => go("Leaderboard")],
    ["Watchlist", () => go("Watchlist")],
  ];
  return (
    <header>
      <div className="wrap topbar">
        <a
          className="brand"
          href="/"
          aria-label="Nostrax home"
          onClick={(e) => {
            if (e.ctrlKey || e.metaKey || e.shiftKey) return;
            e.preventDefault();
            go("Markets");
          }}
        >
          <img className="scholar" src="/454.png" alt="" />
          <svg className="wordmark" viewBox="685 205 1405 295" aria-hidden="true">
            <image href="/453.png" width="2172" height="724" />
          </svg>
        </a>
        <span className="demo">Testnet</span>
        <div className="search">
          <Search size={18} />
          <input
            ref={box}
            value={text}
            placeholder="Search markets..."
            aria-label="Search markets"
            onChange={(e) => {
              type(e.target.value);
              look(true);
            }}
            onFocus={() => look(true)}
            onBlur={() => setTimeout(() => look(false), 160)}
            onKeyDown={(e) => {
              if (e.key === "Escape") box.current?.blur();
              if (e.key !== "Enter" || !text.trim()) return;
              d.go("Markets");
              setQuery(text.trim());
              box.current?.blur();
            }}
          />
          <kbd>/</kbd>
          {focus && (
            <div className="results menu" onMouseDown={(e) => e.preventDefault()}>
              {found.map((m) => (
                <button
                  key={m.key}
                  onClick={() => {
                    type("");
                    setQuery("");
                    box.current?.blur();
                    open(m.key);
                  }}
                >
                  <Mark m={m} />
                  {D.setTitle(m)}
                </button>
              ))}
              {!found.length && <small>No results</small>}
            </div>
          )}
        </div>
        <button className="help" id="help" onClick={() => d.open("How it works")}>
          <Info size={16} />
          How it works
        </button>
        {d.signed && (
          <button className="cash wallet" onClick={() => go("Portfolio")}>
            <small>Test dollars</small>
            {D.money(d.profile.balance)}
          </button>
        )}
        <button className="primary account-btn" disabled={!!d.pending} onClick={() => (d.signed ? go("Portfolio") : d.start())}>
          {d.signed ? "@" + d.username : "Log in"}
        </button>
        <Menu label={<Lines size={22} />} title="Menu" items={items([...pages, ["How it works", () => d.open("How it works")], ...(d.signed ? [["Log out", d.leave] as [string, () => void]] : [])])} />
      </div>
      <nav className="wrap" aria-label="Markets">
        {tabs.map(([p, name], i) => (
          <button key={p} className={tabOf(d.page) === p ? "active" : ""} onClick={() => go(p)}>
            {!i && <TrendingUp size={16} />}
            {name}
          </button>
        ))}
        <Menu
          label={
            <>
              More <ChevronDown size={14} />
            </>
          }
          title="More pages"
          items={items(pages)}
        />
      </nav>
    </header>
  );
}
export function Footer({ d }: { d: D.Demo }) {
  return (
    <>
      <footer className="wrap">
        <small>{D.disclaimer} Built on Stellar.</small>
        <a href="/check.html">Check our trades</a>
        {D.contract && (
          <a href={"https://stellar.expert/explorer/testnet/contract/" + D.contract} target="_blank" rel="noreferrer">
            View the smart contract
          </a>
        )}
      </footer>
      <div className="mobile">
        {(
          [
            [House, "Home", "Markets"],
            [Trophy, "Leaderboard", "Leaderboard"],
            [Wallet, "Portfolio", "Portfolio"],
          ] as const
        ).map(([Icon, name, page]) => (
          <button key={name} aria-current={d.page === page ? "page" : undefined} onClick={() => d.go(page)}>
            <Icon size={20} />
            {name}
          </button>
        ))}
      </div>
    </>
  );
}
