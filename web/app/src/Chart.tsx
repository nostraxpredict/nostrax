import { useState } from "react";
import * as D from "./data";
export function Chart({ r }: { r: D.View }) {
  const [chosen, mode] = useState(false),
    [point, hover] = useState<D.Point>();
  const odds = chosen || D.isEvent(); // sports and politics have no price, only odds
  return (
    <>
      <div className="plot">
        {!r.chart.length ? (
          <div className="placeholder">
            {r.upcoming
              ? "Waiting for round start"
              : r.closed
                ? D.loadingChart(r)
                  ? "Loading chart…"
                  : "No chart for this round"
                : "Waiting for prices"}
          </div>
        ) : (
          <svg
            className="chart"
            role="img"
            aria-label={D.market.title + ": change since the start of the round"}
            viewBox={D.chartBox}
            preserveAspectRatio="none"
            onPointerLeave={() => hover(undefined)}
            onPointerMove={(e) => {
              const box = e.currentTarget.getBoundingClientRect();
              hover(D.selectPoint(r, (e.clientX - box.left) / box.width));
            }}
          >
            {D.grid.map((i) => (
              <g key={i}>
                <line
                  x1={D.gridStart}
                  x2={D.gridEnd}
                  y1={D.lineY(i)}
                  y2={D.lineY(i)}
                />
                <text x={D.labelX} y={D.lineY(i)}>
                  {D.axisLabel(r, i, odds)}
                </text>
              </g>
            ))}
            {D.ticks.map((i) => (
              <text
                key={i}
                x={D.axisX(i)}
                y={D.labelY}
                textAnchor={!i ? "start" : i === D.lastTick ? "end" : "middle"}
              >
                {D.axisTime(r, i)}
              </text>
            ))}
            {D.lines(odds).map((c) => {
              const last = point ?? r.chart.at(-D.unit)!;
              return (
                <g key={c}>
                  <polyline
                    stroke={D.colors[c]}
                    fill="none"
                    strokeLinejoin="round"
                    strokeWidth={D.stroke}
                    points={D.linePoints(r, c, odds)}
                  />
                  {D.known(last, c, odds) && (
                    <circle
                      cx={D.x(r, last)}
                      cy={D.y(r, last, c, odds)}
                      r={D.radius}
                      fill={D.colors[c]}
                    />
                  )}
                </g>
              );
            })}
          </svg>
        )}
        {odds && r.chart.length > 0 && D.noOdds(r) && (
          <div className="chart-note">{D.isEvent() ? "No odds yet" : "No odds: nobody traded this round"}</div>
        )}
        {!odds && r.chart.length > 0 && (
          <div className="chart-note final-note">{r.closed ? D.resultNote : D.estimateNote}</div>
        )}
        {point && r.chart.length > 0 && (
          <output id="tip">
            {D.time(point.time)} ·{" "}
            {D.lines(odds).map((c) => (D.updown() && !odds ? D.pair()[0] : D.name(c)) + " " + D.legend(point, c, odds)).join(" · ")}
          </output>
        )}
      </div>
      <div className="chart-caption">
        {D.lines(odds).map((c) => (
          <span key={c}>
            <i className={"legend " + (c === "YES" ? "gold-line" : "white-line")} /> {D.updown() && !odds ? D.pair()[0] : D.name(c)}
          </span>
        ))}
        <span className="muted feed-label">
          {D.isEvent() ? "Odds from the order book" : "10 exchanges · " + (D.live.delayed ? "Delayed" : "Live")}
        </span>
        {!D.isEvent() && <div className="chart-modes">
          <button className={!odds ? "active" : ""} onClick={() => mode(false)}>
            Price
          </button>
          <button className={odds ? "active" : ""} onClick={() => mode(true)}>
            Odds
          </button>
        </div>}
      </div>
    </>
  );
}
