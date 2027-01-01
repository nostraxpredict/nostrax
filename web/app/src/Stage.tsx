import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import * as D from "./data";
import { lineColors, MarketPlot, Plot } from "./Plot";
import { Badge, CardActions, GameLabel, kindOf, Mark, percentOf, Save, sideOf, Title, volumeOf, type Open } from "./Parts";

const idOf = (m: D.Market) => m.set?.key ?? m.key;
const shortTitle = (m: D.Market) => (D.isEvent(m) ? D.setTitle(m) : D.pair(m).filter((x) => x !== "USD").join(" vs ") + " " + D.duration(m));
const chanceOf = (m: D.Market) => D.cardOf(m)?.chance.YES ?? -1;
/** politics, a game and a crypto market in turn, the most popular ones first */
function featured(all: D.Market[]) {
  const kinds = [all.filter((m) => m.group === "politics"), all.filter((m) => m.group === "sports").sort((a, b) => Number(!!b.playing) - Number(!!a.playing)), all.filter((m) => !D.isEvent(m))],
    out: D.Market[] = [];
  for (let i = 0; i < 4; i++) for (const k of kinds) if (k[i] && out.length < 8) out.push(k[i]!);
  return out;
}
function Slide({ m, open, near }: { m: D.Market; open: Open; near: boolean }) {
  const c = D.cardOf(m),
    question = D.isQuestion(m),
    all = question ? D.siblings(m) : [m],
    top = [...all].sort((a, b) => chanceOf(b) - chanceOf(a)).slice(0, 4),
    ready = near && all.every((x) => D.cardOf(x)),
    g = m.playing && c ? D.gameState(c) : null;
  useEffect(() => {
    if (!question || !ready) return;
    void D.loadLines(m);
    const id = setInterval(() => void D.loadLines(m), 120_000);
    return () => clearInterval(id);
  }, [idOf(m), question, ready, all.length]);
  const lines = top.map((x, i) => ({ name: x.set?.part ?? x.title, color: lineColors[i]!, values: D.lineOf(x) })),
    known = lines.filter((l) => l.values.length),
    last = Math.max(...all.map((x) => D.cardOf(x)?.end ?? 0)),
    volume = all.reduce((n, x) => n + (D.cardOf(x)?.volume ?? 0), 0);
  return (
    <>
      <div className="stageHead">
        <Mark m={m} />
        <div>
          <small>{kindOf(m)}</small>
          <h2>
            <Title m={m} open={open}>
              {D.setTitle(m)}
            </Title>
          </h2>
        </div>
        <Save m={m} />
      </div>
      <div className="stageBody">
        <div className="stageSide">
          {question
            ? top.map((x) => (
                <div key={x.key} className="stageRow">
                  <Title m={x} open={open}>
                    {x.set?.part ?? x.title}
                  </Title>
                  <b>{percentOf(D.cardOf(x)?.chance.YES)}</b>
                </div>
              ))
            : D.coins.map((s, i) => (
                <div key={s} className="stageRow">
                  <span>
                    {D.isGame(m) && <Badge m={m} i={i} />}
                    {D.labels(m)[i]}
                  </span>
                  <b>{g?.score ? g.score[i] : percentOf(c?.chance[s])}</b>
                </div>
              ))}
          {question && all.length > top.length && <small className="stageMore">+{all.length - top.length} more</small>}
          {!D.isEvent(m) && D.updown(m) && (
            <div className="stageRow quiet">
              <span>Price to beat</span>
              <b>{c?.startPrice ? D.money(c.startPrice) : D.blank}</b>
            </div>
          )}
          {!question && (!m.playing || c?.open) && <CardActions m={m} open={open} />}
        </div>
        <div className="stageChart">
          {question && (
            <div className="legend">
              {top.map((x, i) => (
                <span key={x.key}>
                  <i style={{ background: lineColors[i] }} />
                  {x.set?.part ?? x.title} <b>{percentOf(D.cardOf(x)?.chance.YES)}</b>
                </span>
              ))}
            </div>
          )}
          {!near ? (
            <div className="plot placeholder" />
          ) : question ? (
            <Plot title={D.setTitle(m) + ": chance of the answers"} odds empty="Loading chart…" format={(v) => Math.round(v) + "%"} lines={known.length ? known : lines} />
          ) : (
            <MarketPlot m={m} chart={c?.chart ?? []} startPrice={c?.startPrice ?? null} returns={c?.returns} empty={c ? "Waiting for the first prices" : "Loading…"} />
          )}
        </div>
      </div>
      <div className="between stageFoot">
        <span>{c ? volumeOf(volume) : D.blank} Vol</span>
        <span>
          {g ? (
            <>
              <GameLabel g={g} /> · {(c!.inGame ? "" : "Odds before the game · ") + g.note}
            </>
          ) : !c ? (
            D.blank
          ) : !D.isEvent(m) ? (
            <>
              Reflector decides · <span className="tile-clock">{c.closing ? "Closing " : ""}{c.clock}</span>
            </>
          ) : m.group === "sports" ? (
            "Starts in " + c.clock
          ) : (
            "Ends " + D.day(last)
          )}
        </span>
      </div>
    </>
  );
}
/** The large cards of the home page, one at a time. It moves on by itself until somebody uses it; the running dot is the clock. */
export function Stage({ list, open }: { list: D.Market[]; open: Open }) {
  const slides = featured(list),
    n = slides.length,
    track = useRef<HTMLDivElement>(null),
    shown = useRef(""),
    [at, set] = useState(0),
    [auto, setAuto] = useState(true);
  const now = Math.min(at, n - 1);
  const go = (i: number, smooth = true) => {
    const t = track.current;
    if (t) t.scrollTo({ left: ((i + n) % n) * t.clientWidth, behavior: smooth && !matchMedia("(prefers-reduced-motion: reduce)").matches ? "smooth" : "instant" });
  };
  const pick = (i: number) => {
    setAuto(false);
    go(i);
  };
  const ids = slides.map(idOf).join();
  // the list or the width changed: the same market stays in view
  useEffect(() => {
    const t = track.current;
    if (!t) return;
    const stay = () => go(Math.max(0, ids.split(",").indexOf(shown.current)), false);
    stay();
    const o = new ResizeObserver(stay);
    o.observe(t);
    return () => o.disconnect();
  }, [ids]);
  if (!n) return null;
  const before = slides[(now + n - 1) % n]!,
    after = slides[(now + 1) % n]!;
  return (
    <section className={"stage" + (auto ? " runs" : "")} aria-roledescription="carousel" aria-label="Featured markets">
      <div
        className="stageTrack"
        ref={track}
        onPointerDown={(e) => e.pointerType !== "mouse" && setAuto(false)}
        onWheel={(e) => Math.abs(e.deltaX) > Math.abs(e.deltaY) && setAuto(false)}
        onScroll={(e) => {
          const i = Math.min(n - 1, Math.round(e.currentTarget.scrollLeft / Math.max(1, e.currentTarget.clientWidth)));
          shown.current = idOf(slides[i]!);
          set(i);
        }}
      >
        {slides.map((m, i) => (
          <article key={idOf(m)} className="stageCard" aria-roledescription="slide" aria-label={i + 1 + " of " + n} ref={(e) => void e?.toggleAttribute("inert", i !== now)}>
            <Slide m={m} open={open} near={Math.min(Math.abs(i - now), n - Math.abs(i - now)) < 2} />
          </article>
        ))}
      </div>
      {n > 1 && (
        <div className="stageNav">
          <button aria-label={"Previous market: " + shortTitle(before)} onClick={() => pick(now - 1)}>
            <ChevronLeft size={17} />
            <span>{shortTitle(before)}</span>
          </button>
          <span className="dots">
            {slides.map((m, i) => (
              <button key={idOf(m)} aria-label={"Show " + shortTitle(m)} aria-current={i === now} onClick={() => pick(i)}>
                <i>{i === now && <em key={now} onAnimationEnd={() => go(now + 1)} />}</i>
              </button>
            ))}
          </span>
          <button aria-label={"Next market: " + shortTitle(after)} onClick={() => pick(now + 1)}>
            <span>{shortTitle(after)}</span>
            <ChevronRight size={17} />
          </button>
        </div>
      )}
    </section>
  );
}
/** next to the large card: what is popular, and the next games */
export function Hot({ list, open, go, explore }: { list: D.Market[]; open: Open; go: (p: "Politics" | "Sports") => void; explore: () => void }) {
  const politics = list.filter((m) => m.group === "politics").slice(0, 5),
    games = list.filter((m) => D.isGame(m) && D.cardOf(m)).sort((a, b) => Number(!!b.playing) - Number(!!a.playing)).slice(0, 2);
  if (!politics.length && !games.length) return null;
  return (
    <aside className="hot">
      {!!politics.length && (
        <section>
          <h2>
            <button onClick={() => go("Politics")}>
              Hot topics <ChevronRight size={17} />
            </button>
          </h2>
          {politics.map((m, i) => {
            const best = [...D.siblings(m)].sort((a, b) => chanceOf(b) - chanceOf(a))[0]!;
            return (
              <div key={idOf(m)} className="hotRow">
                <i>{i + 1}</i>
                <Title m={m} open={open}>
                  {D.setTitle(m)}
                </Title>
                <b>{percentOf(D.cardOf(best)?.chance.YES)}</b>
              </div>
            );
          })}
        </section>
      )}
      {!!games.length && (
        <section>
          <h2>
            <button onClick={() => go("Sports")}>
              Games <ChevronRight size={17} />
            </button>
          </h2>
          {games.map((m) => {
            const c = D.cardOf(m)!,
              g = m.playing ? D.gameState(c) : null;
            return (
              <div key={idOf(m)} className="hotGame">
                <small>{g ? <GameLabel g={g} /> : (m.league ?? "NBA") + " · starts in " + c.clock}</small>
                {D.coins.map((s, i) => (
                  <div key={s}>
                    <Badge m={m} i={i} />
                    <Title m={m} open={open}>
                      {sideOf(m, i).name}
                    </Title>
                    <b>{g?.score ? g.score[i] : percentOf(c.chance[s])}</b>
                  </div>
                ))}
              </div>
            );
          })}
        </section>
      )}
      <button className="explore" onClick={explore}>
        Explore all
      </button>
    </aside>
  );
}
