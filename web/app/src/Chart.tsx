import { useState } from "react";
import * as D from "./data";
export function Chart({ r }: { r: D.View }) {
  const [odds, mode] = useState(false),
    [point, hover] = useState<D.Point>();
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
            aria-label="BTC and SOL return since the start of the round"
            viewBox={D.chartBox}
            preserveAspectRatio="none"
            onPointerLeave={() => hover(undefined)}
            onPointerMove={(e) => {
              const box = e.currentTarget.getBoundingClientRect();
              hover(D.selectPoint(r, (e.clientX - box.left) / box.width));
            }}
          >
            {!odds && (
              <g className="final-minute">
                <title>{D.finalMinute.text}</title>
                <rect
                  x={D.finalMinute.x}
                  y={D.finalMinute.y}
                  width={D.finalMinute.width}
                  height={D.finalMinute.height}
                />
              </g>
            )}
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
            {D.coins.map((c) => {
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
          <div className="chart-note">No odds: nobody traded this round</div>
        )}
        {!odds && r.chart.length > 0 && (
          <div className="chart-note final-note">{D.finalMinute.text}</div>
        )}
        {point && r.chart.length > 0 && (
          <output id="tip">
            {D.time(point.time)} ·{" "}
            {D.coins.map((c) => c + " " + D.legend(point, c, odds)).join(" · ")}
          </output>
        )}
      </div>
      <div className="chart-caption">
        <span>
          <i className="legend gold-line" /> BTC
        </span>
        <span>
          <i className="legend white-line" /> SOL
        </span>
        <span className="muted feed-label">
          Binance · {D.live.delayed ? "Delayed" : "Live"}
        </span>
        <div className="chart-modes">
          <button className={!odds ? "active" : ""} onClick={() => mode(false)}>
            Price
          </button>
          <button className={odds ? "active" : ""} onClick={() => mode(true)}>
            Odds
          </button>
        </div>
      </div>
    </>
  );
}
