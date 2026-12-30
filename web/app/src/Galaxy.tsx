import { useEffect, useRef } from "react";

/** the same sky on every visit */
function dice(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function draw(el: HTMLCanvasElement) {
  const g = el.getContext("2d");
  if (!g) return;
  const w = el.clientWidth,
    h = el.clientHeight,
    zoom = Math.min(devicePixelRatio || 1, 2),
    next = dice(2026),
    bell = () => (next() + next() + next() - 1.5) / 1.5;
  el.width = w * zoom;
  el.height = h * zoom;
  g.scale(zoom, zoom);
  const glow = (x: number, y: number, r: number, color: string) => {
    const f = g.createRadialGradient(x, y, 0, x, y, r);
    f.addColorStop(0, color);
    f.addColorStop(1, "transparent");
    g.fillStyle = f;
    g.fillRect(x - r, y - r, 2 * r, 2 * r);
  };
  // far stars
  for (let i = 0; i < (w * h) / 2600; i++) {
    const big = next() > 0.96;
    g.fillStyle = `rgba(255,255,255,${0.12 + next() * (big ? 0.75 : 0.4)})`;
    g.beginPath();
    g.arc(next() * w, next() * h, big ? 1.3 : 0.35 + next() * 0.5, 0, 7);
    g.fill();
  }
  // the galaxy: a tilted spiral with two arms and a golden heart
  g.translate(w * (w > 900 ? 0.7 : 0.5), h * 0.44);
  g.rotate(-0.36);
  g.scale(1, 0.46);
  g.globalCompositeOperation = "lighter";
  const size = Math.max(w * 0.56, h * 0.62);
  glow(0, 0, size, "rgba(74,78,190,0.34)");
  glow(0, 0, size * 0.5, "rgba(160,90,185,0.26)");
  glow(0, 0, size * 0.24, "rgba(253,205,90,0.42)");
  glow(0, 0, size * 0.09, "rgba(255,240,200,0.65)");
  const at = (far: number, arm: number, loose: number): [number, number] => {
    const turn = arm * Math.PI + far * 6.6 + bell() * loose;
    return [Math.cos(turn) * far * size, Math.sin(turn) * far * size];
  };
  for (let i = 0; i < 90; i++) {
    const far = 0.12 + next() * 0.8,
      [x, y] = at(far, i % 2, 0.35);
    glow(x, y, size * (0.05 + next() * 0.09), i % 5 ? "rgba(88,110,235,0.15)" : "rgba(224,92,170,0.17)");
  }
  for (let i = 0; i < 12000; i++) {
    const far = Math.pow(next(), 0.75),
      [x, y] = at(far, i % 2, 0.35 + (1 - far) * 0.9),
      r = 0.3 + next() * next() * 1.3;
    g.fillStyle = `hsla(${far < 0.26 ? 44 : next() > 0.88 ? 325 : 222},85%,${78 + next() * 16}%,${(1 - far * 0.75) * (0.2 + next() * 0.6)})`;
    g.fillRect(x, y, r, r * 1.8);
  }
}
/** the sky behind the home page; drawn once, so it costs nothing while prices move */
export function Galaxy() {
  const sky = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let width = 0,
      wait: ReturnType<typeof setTimeout>;
    const paint = () => {
      if (!sky.current || innerWidth === width) return; // phones change the height while scrolling
      width = innerWidth;
      draw(sky.current);
    };
    const later = () => {
      clearTimeout(wait);
      wait = setTimeout(paint, 150);
    };
    paint();
    addEventListener("resize", later);
    return () => {
      clearTimeout(wait);
      removeEventListener("resize", later);
    };
  }, []);
  return <canvas ref={sky} className="galaxy" aria-hidden="true" />;
}
