import { useState, type PointerEvent } from "react";
import * as D from "./data";

export type Line = { name: string; values: [number, number][]; /** shown at the end of the line */ label?: string; /** own colour: the names stand above the chart and next to the mouse */ color?: string };
/** the answers of one question */
export const lineColors = ["#fdda24", "#4f8cff", "#35d08e", "#ff8a3d"];
/** Every chart of the page: one or two lines over time, with an optional dashed level. */
export function Plot({ title, lines, format, target, targetText = "Price to beat", odds = false, tall = false, empty }: { title: string; lines: Line[]; format: (v: number) => string; target?: number | null; targetText?: string; odds?: boolean; tall?: boolean; empty: string }) {
  const [at, hover] = useState<number | null>(null);
  const all = lines.flatMap((l) => l.values);
  if (lines.some((l) => !l.values.length)) return <div className={"plot placeholder " + (tall ? "tall" : "")}>{empty}</div>;
  const from = Math.min(...all.map((p) => p[0])),
    to = Math.max(from + 1000, ...all.map((p) => p[0]));
  const v = [...all.map((p) => p[1]), ...(target == null ? [] : [target])];
  const min = Math.min(...v),
    max = Math.max(...v),
    pad = Math.max((max - min) * 0.15, odds ? 4 : Math.abs(max) * 0.00001 || 0.00001);
  const lo = odds ? Math.max(0, min - pad) : min - pad,
    hi = odds ? Math.min(100, max + pad) : max + pad;
  const x = (t: number) => ((t - from) / (to - from)) * 100,
    y = (p: number) => ((hi - p) / (hi - lo)) * 100;
  const near = (l: Line) => (at === null ? l.values.at(-1)! : l.values.reduce((a, b) => (Math.abs(b[0] - at) < Math.abs(a[0] - at) ? b : a)));
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const b = e.currentTarget.getBoundingClientRect();
    hover(from + Math.min(1, Math.max(0, (e.clientX - b.left) / b.width)) * (to - from));
  };
  const stamp = (t: number) => (to - from > 86_400_000 ? new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : to - from > 3_600_000 ? D.time(t) : new Date(t).toLocaleTimeString("en-US", { hour12: false }));
  // names at the end of two lines must not cover each other
  const ends = lines.map((l) => y(l.values.at(-1)![1]));
  const place = (i: number) => (lines.length < 2 || Math.abs(ends[0]! - ends[1]!) > 34 ? ends[i]! : Math.min(83, Math.max(17, (ends[0]! + ends[1]!) / 2)) + ((ends[i]! < ends[1 - i]! || (ends[0] === ends[1] && !i)) ? -17 : 17));
  const named = lines.some((l) => l.label);
  // names next to the mouse, from top to bottom without covering each other
  const tags = at === null ? [] : lines.filter((l) => l.color && at >= l.values[0]![0]).map((l) => ({ l, top: y(near(l)[1]) })).sort((a, b) => a.top - b.top);
  tags.forEach((q, i) => (q.top = Math.max(q.top, i ? tags[i - 1]!.top + 9 : 5)));
  for (let i = tags.length - 1, low = 97; i >= 0; i--, low -= 9) tags[i]!.top = Math.min(tags[i]!.top, low);
  return (
    <div className={"plot " + (tall ? "tall" : "") + (named ? " named" : "")}>
      <div className="graph" onPointerMove={move} onPointerLeave={() => hover(null)}>
        {[0, 0.25, 0.5, 0.75, 1].map((q) => (
          <div key={q} className="gridline" style={{ top: q * 100 + "%" }}>
            <span>{format(hi - q * (hi - lo))}</span>
          </div>
        ))}
        {target != null && (
          <div className="target" style={{ top: y(target) + "%" }}>
            <small>{targetText + " " + format(target)}</small>
          </div>
        )}
        <svg className="chart" viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label={title}>
          {lines.map((l) => (
            <polyline key={l.name} style={l.color ? { stroke: l.color } : undefined} points={l.values.map((p) => x(p[0]).toFixed(2) + "," + y(p[1]).toFixed(2)).join(" ")} />
          ))}
        </svg>
        {lines.filter((l) => !l.color || at === null || at >= l.values[0]![0]).map((l) => (
          <i key={l.name} className="point" style={{ left: x(near(l)[0]) + "%", top: y(near(l)[1]) + "%", ...(l.color ? { background: l.color } : {}) }} />
        ))}
        {named &&
          lines.map((l, i) => (
            <span key={l.name} className="endteam" style={{ top: place(i) + "%" }}>
              {l.label}
              <b>{format(near(l)[1])}</b>
            </span>
          ))}
        {at !== null && (
          <div className="cross" style={{ left: x(at) + "%" }}>
            <span style={x(at) > 50 ? { right: 0 } : { left: 0 }}>
              {tags.length ? new Date(at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : stamp(at) + " · " + lines.map((l) => format(near(l)[1])).join(" / ")}
            </span>
            {tags.map(({ l, top }) => (
              <em key={l.name} className={x(at) > 50 ? "before" : ""} style={{ top: top + "%", borderColor: l.color }}>
                {l.name} <b>{format(near(l)[1])}</b>
              </em>
            ))}
          </div>
        )}
      </div>
      <div className="axis">
        {[0, 1 / 3, 2 / 3, 1].map((q) => (
          <span key={q}>{stamp(from + q * (to - from))}</span>
        ))}
      </div>
    </div>
  );
}
/** The chart of a market: price (or change, or odds) of a round, odds for sports and politics. */
export function MarketPlot({ m, chart, startPrice, returns, odds = false, tall, empty = "Waiting for prices" }: { m: D.Market; chart: D.Point[]; startPrice: number | null; returns?: Record<D.Coin, number> | null; odds?: boolean; tall?: boolean; empty?: string }) {
  if (odds || D.isEvent(m)) {
    const names = D.labels(m),
      known = chart.filter((p) => p.YESchance !== null);
    return (
      <Plot
        title={m.title + ": chance of both sides"}
        odds
        tall={tall}
        empty={chart.length ? "No odds yet" : empty}
        format={(v) => Math.round(v) + "%"}
        lines={D.coins.map((c, i) => ({ name: c, label: names[i], values: known.map((p) => [p.time, p[c === "YES" ? "YESchance" : "NOchance"]!]) }))}
      />
    );
  }
  if (!D.updown(m))
    return (
      <Plot
        title={m.title + ": change since the start of the round"}
        tall={tall}
        empty={empty}
        format={D.pct}
        target={0}
        targetText="Start"
        lines={D.coins.map((c, i) => ({ name: c, label: m.names[i], values: [...chart, ...(returns && chart.length ? [{ ...chart.at(-1)!, ...returns }] : [])].map((p) => [p.time, p[c]]) }))}
      />
    );
  return (
    <Plot
      title={m.title + ": five-minute average price"}
      tall={tall}
      empty={empty}
      format={startPrice ? D.money : D.pct}
      target={startPrice ?? 0}
      targetText={startPrice ? "Price to beat" : "Start"}
      lines={[{ name: "price", values: chart.map((p) => [p.time, startPrice ? startPrice * (1 + p.YES) : p.YES]) }]}
    />
  );
}
