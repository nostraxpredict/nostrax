import { useState } from "react";
import { SlidersHorizontal, X } from "lucide-react";
import * as D from "./data";
import { Hot, Stage } from "./Stage";
import { Badge, CardActions, Choice, GameLabel, Mark, Menu, Save, Title, kindOf, sideOf, percentOf, volumeOf, type Open } from "./Parts";
import { Feedback } from "./Pages";

/** a question with several dates or names: the two most likely, the rest on its page */
function Several({ m, open }: { m: D.Market; open: Open }) {
  const all = D.siblings(m),
    volume = all.reduce((n, x) => n + (D.cardOf(x)?.volume ?? 0), 0),
    last = Math.max(...all.map((x) => D.cardOf(x)?.end ?? 0)),
    top = [...all].sort((a, b) => (D.cardOf(b)?.chance.YES ?? -1) - (D.cardOf(a)?.chance.YES ?? -1)).slice(0, 2);
  return (
    <article className="panel card market-tile several">
      <div className="tileHead">
        <Mark m={m} />
        <h3>
          <Title m={m} open={open}>
            {D.setTitle(m)}
          </Title>
        </h3>
      </div>
      <div className="partRows">
        {top.map((x) => (
          <div key={x.key} className="partRow">
            <Title m={x} open={open}>
              {x.set?.part ?? x.title}
            </Title>
            <b>{percentOf(D.cardOf(x)?.chance.YES)}</b>
            <Choice m={x} open={open} />
          </div>
        ))}
      </div>
      <div className="tileFoot">
        <span>{volumeOf(volume)} Vol</span>
        <span className="tile-time">{all.length > 2 ? "+" + (all.length - 2) + " more" : last ? D.countdown(Math.max(0, Math.ceil((last - D.nowMs()) / 1000))) : D.blank}</span>
        <Save m={m} />
      </div>
    </article>
  );
}
function Card({ m, open }: { m: D.Market; open: Open }) {
  const c = D.cardOf(m),
    g = m.playing && c ? D.gameState(c) : null;
  return (
    <article className={"panel card market-tile" + (m.playing ? " playing" : "")}>
      {D.isGame(m) ? (
        <div className="teams">
          {D.coins.map((s, i) => (
            <div key={s}>
              <Badge m={m} i={i} />
              <h3>{i ? sideOf(m, 1).name : <Title m={m} open={open}>{sideOf(m, 0).name}</Title>}</h3>
              <b>{g ? (g.score?.[i] ?? D.blank) : percentOf(c?.chance[s])}</b>
            </div>
          ))}
        </div>
      ) : (
        <div className="tileHead">
          <Mark m={m} />
          <h3>
            <Title m={m} open={open} />
            {!D.isEvent(m) && <small className="length">{D.duration(m)}</small>}
          </h3>
          <div className="gauge">
            <svg viewBox="0 0 70 40" aria-hidden="true">
              <path d="M5 35 A30 30 0 0 1 65 35" stroke="var(--line)" />
              <path d="M5 35 A30 30 0 0 1 65 35" pathLength="100" strokeDasharray={Math.round((c?.chance.YES ?? 0) * 100) + " 100"} stroke={(c?.chance.YES ?? 0) < 0.5 ? "#e5484d" : "#22b573"} />
            </svg>
            <b>{percentOf(c?.chance.YES)}</b>
            <small>{m.names[0] === "Yes" ? "chance" : m.names[0]}</small>
          </div>
        </div>
      )}
      {m.playing && !c?.open ? <p className="gameNote">{g?.note ?? "Loading…"}</p> : <CardActions m={m} open={open} />}
      <div className="tileFoot">
        {!D.isEvent(m) && <strong>● LIVE</strong>}
        {g && <GameLabel g={g} />}
        <span>{c ? volumeOf(c.volume) : D.blank} Vol</span>
        {D.isGame(m) && !g && <span>{m.league ?? "NBA"}</span>}
        <span className="tile-time">{g ? "" : !c ? D.blank : c.closing ? (D.isEvent(m) ? "Trading ended" : "Closing " + c.clock) : (m.group === "sports" ? "Starts in " : "") + c.clock}</span>
        <Save m={m} />
      </div>
    </article>
  );
}
function Cards({ list, open }: { list: D.Market[]; open: Open }) {
  return (
    <div className="cards">
      {list.map((m) => (
        m.group === "politics" && D.siblings(m).length > 1 ? <Several key={m.set!.key} m={m} open={open} /> : <Card key={m.key} m={m} open={open} />
      ))}
    </div>
  );
}
const topics: Record<string, (m: D.Market) => boolean> = {
  All: () => true,
  Bitcoin: (m) => D.pair(m).includes("BTC"),
  Ethereum: (m) => D.pair(m).includes("ETH"),
  Sports: (m) => m.group === "sports",
  Politics: (m) => m.group === "politics",
};
const sorts = ["Trending", "Volume", "Ending soon"];
/** the home page and the pages of one kind of market */
export function Browse({ d, open, query, clear }: { d: D.Demo; open: Open; query: string; clear: () => void }) {
  const [topic, choose] = useState("All"),
    [sort, setSort] = useState(sorts[0]!);
  const all = D.leads(D.menu()),
    crypto = all.filter((m) => !D.isEvent(m)),
    other = all.filter((m) => D.isEvent(m)).sort((a, b) => Number(!!b.playing) - Number(!!a.playing) || (a.playing ? (b.endS ?? 0) - (a.endS ?? 0) : 0)), // the game being played comes first
    home = d.page === "Markets" && !query;
  const text = query.toLowerCase().trim();
  const list = all.filter(
    query
      ? (m) => [...D.words(m), ...(D.isEvent(m) ? [] : [m.title, m.question, ...m.names]), ...D.pair(m), kindOf(m)].join(" ").toLowerCase().includes(text)
      : d.page === "Crypto"
        ? (m) => !D.isEvent(m)
        : d.page === "Politics"
          ? topics.Politics!
          : d.page === "Watchlist"
            ? (m) => D.siblings(m).some((x) => D.isSaved(x.key))
            : topics[topic]!,
  );
  const of = (m: D.Market) => D.cardOf(m);
  if (sort === "Volume") list.sort((a, b) => (of(b)?.volume ?? 0) - (of(a)?.volume ?? 0));
  if (sort === "Ending soon") list.sort((a, b) => (of(a)?.end ?? 0) - (of(b)?.end ?? 0));
  return (
    <main className="wrap home">
      {D.maintenance && <p className="gold">{D.maintenance}</p>}
      {!d.screen && <Feedback d={d} />}
      {home && (
        <>
          <h1 className="unseen">Prediction markets</h1>
          <div className="front">
            <Stage list={[...other, ...crypto]} open={open} />
            <Hot list={other} open={open} go={(p) => d.go(p)} explore={() => document.querySelector(".listHead")?.scrollIntoView({ behavior: "smooth" })} />
          </div>
        </>
      )}
      <div className="between listHead">
        <h2>{query ? "Results for “" + query + "”" : home ? "All markets" : d.page === "Crypto" ? "Cryptocurrency" : d.page}</h2>
        <div className="between">
          {query && (
            <button className="topic" onClick={clear}>
              <X size={14} /> Clear
            </button>
          )}
          <Menu label={<SlidersHorizontal size={18} />} title="Sort" items={sorts.map((s) => ({ key: s, text: (s === sort ? "✓ " : "") + s, on: () => setSort(s) }))} />
        </div>
      </div>
      {home && (
        <div className="topics">
          {Object.keys(topics).map((x) => (
            <button key={x} aria-pressed={x === topic} onClick={() => choose(x)}>
              {x}
            </button>
          ))}
        </div>
      )}
      <Cards list={list} open={open} />
      {!list.length && (
        <div className="none">
          {d.page === "Watchlist" && !query ? "Bookmark a market to find it here." : d.page === "Politics" && !query ? "No politics question is open right now. The next one appears here by itself." : "No matching markets."}
          <button
            className="gold"
            onClick={() => {
              clear();
              choose("All");
              d.go("Markets");
            }}
          >
            All markets
          </button>
        </div>
      )}
    </main>
  );
}
