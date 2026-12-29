import { useState } from "react";
import { ChevronLeft, ChevronRight, SlidersHorizontal, X } from "lucide-react";
import * as D from "./data";
import { MarketPlot } from "./Plot";
import { Actions, Badge, Mark, Menu, Save, Title, kindOf, percentOf, type Open } from "./Parts";
import { Feedback } from "./Pages";
import { team } from "./teams";

function Card({ m, open }: { m: D.Market; open: Open }) {
  const c = D.cardOf(m),
    names = D.teamNames(m);
  return (
    <article className="panel card market-tile">
      {m.group === "sports" ? (
        <div className="teams">
          {D.coins.map((s, i) => (
            <div key={s}>
              <Badge label={m.names[i]!} name={names[i]} />
              <h3>{i ? team(m.names[1], names[1]).name : <Title m={m} open={open}>{team(m.names[0], names[0]).name}</Title>}</h3>
              <b>{percentOf(c?.chance[s])}</b>
            </div>
          ))}
        </div>
      ) : (
        <div className="tileHead">
          <Mark m={m} />
          <h3>
            <Title m={m} open={open} />
          </h3>
          <div className="gauge">
            <svg viewBox="0 0 70 40" aria-hidden="true">
              <path d="M5 35 A30 30 0 0 1 65 35" stroke="var(--line)" />
              <path d="M5 35 A30 30 0 0 1 65 35" pathLength="100" strokeDasharray={Math.round((c?.chance.YES ?? 0) * 100) + " 100"} stroke="var(--gold)" />
            </svg>
            <b>{percentOf(c?.chance.YES)}</b>
            <small>{m.names[0]}</small>
          </div>
        </div>
      )}
      <Actions m={m} open={open} />
      <div className="tileFoot">
        {!D.isEvent(m) && <strong>● LIVE</strong>}
        <span>{c ? D.money(c.volume) : D.blank} Vol</span>
        <span className="tile-time">{!c ? D.blank : c.closing ? (D.isEvent(m) ? "Trading ended" : "Closing " + c.clock) : (m.group === "sports" ? "Starts in " : "") + c.clock}</span>
        <Save m={m} />
      </div>
    </article>
  );
}
/** One of the two large cards; the arrows show the next market of its group. */
function Spotlight({ list, open }: { list: D.Market[]; open: Open }) {
  const [n, set] = useState(0);
  const m = list[n % list.length]!,
    c = D.cardOf(m),
    event = D.isEvent(m);
  const lead = c && c.chance.NO !== null && c.chance.YES !== null && c.chance.NO > c.chance.YES ? 1 : 0,
    names = m.group === "sports" ? D.teamNames(m) : m.names;
  const main = !c
    ? D.blank
    : event
      ? c.chance.YES === null
        ? D.blank
        : names[lead] + " " + percentOf(lead ? c.chance.NO : c.chance.YES)
      : D.updown(m)
        ? c.startPrice && c.returns
          ? D.money(c.startPrice * (1 + c.returns.YES))
          : D.blank
        : c.leader || D.blank;
  return (
    <article className="focusMarket">
      <div className="between">
        <div className="category">
          <Mark m={m} />
          {kindOf(m)}
        </div>
        <div className="spin">
          <Save m={m} />
          {list.length > 1 && (
            <>
              <button aria-label="Previous market" onClick={() => set((n + list.length - 1) % list.length)}>
                <ChevronLeft size={17} />
              </button>
              <button aria-label="Next market" onClick={() => set((n + 1) % list.length)}>
                <ChevronRight size={17} />
              </button>
            </>
          )}
        </div>
      </div>
      <div className="between readout">
        <div>
          <h2>
            <Title m={m} open={open} />
          </h2>
          <b>{main}</b>
        </div>
        <div>
          <small>{m.group === "sports" ? "Starts in" : "Time left"}</small>
          <b>{c ? c.clock : D.blank}</b>
        </div>
      </div>
      <MarketPlot m={m} chart={c?.chart ?? []} startPrice={c?.startPrice ?? null} returns={c?.returns} empty={c ? "Waiting for the first prices of this round" : "Loading…"} />
      <Actions m={m} open={open} />
      <p className="decides">{!event ? "Live estimate, Reflector decides" : m.group === "sports" ? "Pays out after the game" : "Pays out once the answer is known"}</p>
    </article>
  );
}
function Cards({ list, open }: { list: D.Market[]; open: Open }) {
  return (
    <div className="cards">
      {list.map((m) => (
        <Card key={m.key} m={m} open={open} />
      ))}
    </div>
  );
}
const topics: Record<string, (m: D.Market) => boolean> = {
  All: () => true,
  Bitcoin: (m) => D.pair(m).includes("BTC"),
  Ethereum: (m) => D.pair(m).includes("ETH"),
  NBA: (m) => m.group === "sports",
  Politics: (m) => m.group === "politics",
};
const sorts = ["Trending", "Volume", "Ending soon"];
/** the home page and the pages of one kind of market */
export function Browse({ d, open, query, clear }: { d: D.Demo; open: Open; query: string; clear: () => void }) {
  const [topic, choose] = useState("All"),
    [sort, setSort] = useState(sorts[0]!),
    [events, showEvents] = useState(false);
  const all = D.menu(),
    crypto = all.filter((m) => !D.isEvent(m)),
    other = all.filter((m) => D.isEvent(m)),
    home = d.page === "Markets" && !query;
  const text = query.toLowerCase().trim();
  const list = all.filter(
    query
      ? (m) => [m.title, m.question, ...m.names, ...D.pair(m), kindOf(m)].join(" ").toLowerCase().includes(text)
      : d.page === "Crypto"
        ? (m) => !D.isEvent(m)
        : d.page === "Politics"
          ? topics.Politics!
          : d.page === "Watchlist"
            ? (m) => D.isSaved(m.key)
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
          {!!other.length && (
            <div className="featuredSwitch" aria-label="Featured markets">
              <button aria-pressed={!events} onClick={() => showEvents(false)}>
                Crypto
              </button>
              <button aria-pressed={events} onClick={() => showEvents(true)}>
                NBA and politics
              </button>
            </div>
          )}
          <div className={"duet " + (events ? "showingEvents" : "") + (other.length ? "" : " single")}>
            {!!crypto.length && <Spotlight list={crypto} open={open} />}
            {!!other.length && <Spotlight list={other} open={open} />}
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
