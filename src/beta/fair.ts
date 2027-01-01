// Fair price of "BTC wins" and the quotes the market-making bot derives from it. Pure functions: the same code runs live and in the replay of past prices.
const erf = (x: number): number => {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
};
export const normCdf = (z: number): number => 0.5 * (1 + erf(z / Math.SQRT2));
const normPdf = (z: number) => Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI);
/** seconds of the average that decides a round (Reflector: five minutes = the whole round) */
export const W = 300;
/** State of a round seen at time t. `lead` = expected final log return of BTC minus that of SOL if prices stayed where they are now (the finished part of both averages included). */
export interface RoundState {
  /** seconds until the end mark */
  left: number;
  lead: number;
  /** seconds of the final average already fixed */
  known: number;
  /** seconds of the whole round (default: five minutes, the same as the average) */
  len?: number;
}
/** Variance (in units of sigma^2 per second) still open. During the round a price move only counts for the seconds after it. Before the round it moves the start average as well: only the part of the start average that is already fixed makes a difference. */
export function openVariance(left: number, len = W): number {
  if (left <= 0) return 0;
  if (left <= W) return left ** 3 / (3 * W * W);
  /* a longer round: until the last five minutes a move counts fully */
  if (left <= len) return left - W + W / 3;
  const l = Math.min(left - len, W);
  return (W / 3) * (1 - (1 - l / W) ** 3) + (len - W) + W / 3;
}
/** The estimate itself is not exact: it follows one exchange inside the running minute, and busy minutes weigh more than quiet ones. Measured against Reflector's real prices (evidence/oracle/estimate-calibration-1.log). */
export const EST = { scale: 0.9, error: 0.00008 };
export function fairYes(s: RoundState, sigma: number, e = EST): { p: number; sd: number } {
  const sd = s.left <= 0 ? 0 : Math.hypot(sigma * e.scale * Math.sqrt(openVariance(s.left, s.len)), e.error);
  if (sd <= 0) return { p: s.lead > 0 ? 1 : s.lead < 0 ? 0 : 0.5, sd: 0 };
  return { p: normCdf(s.lead / sd), sd };
}
/** Volatility of the difference of the two log returns per square root second, from 10-second steps (1-second steps are dominated by the price tick of SOL). Exponentially weighted, never below `floor`. */
export class RelVol {
  private v: number | null = null;
  private prev: { t: number; x: number } | null = null;
  constructor(
    private readonly halfLifeS = 600,
    readonly floor = 6e-6,
    private readonly step = 10,
  ) {}
  /** x = ln(BTC) - ln(SOL) */
  update(tS: number, x: number): void {
    if (!this.prev) {
      this.prev = { t: tS, x };
      return;
    }
    const dt = tS - this.prev.t;
    if (dt < this.step) return;
    const s = (x - this.prev.x) ** 2 / dt;
    const w = 0.5 ** (dt / this.halfLifeS);
    if (dt <= 60) this.v = this.v === null ? s : this.v * w + s * (1 - w);
    this.prev = { t: tS, x };
  }
  /** Learns from the last ten minutes of closing prices, so that the market maker is back at once after a restart. `x(t)` = the same value as in update(), undefined where it is not known. */
  static from(x: (tS: number) => number | undefined, nowS: number): RelVol {
    const v = new RelVol(),
      end = Math.floor(nowS) - 2;
    for (let t = end - 600; t <= end; t += v.step) {
      const y = x(t);
      if (y !== undefined) v.update(t, y);
    }
    return v;
  }
  get sigma(): number {
    return Math.max(this.floor, Math.sqrt(this.v ?? 0) || 0);
  }
  get ready(): boolean {
    return this.v !== null;
  }
}
/** Volatility per square root second from closing prices `stepS` apart, for long rounds: the newest prices weigh most. null = too few. */
export function pastSigma(closes: readonly number[], stepS: number, halfLifeS: number, floor = 6e-6): number | null {
  let v = 0,
    w = 0,
    k = 1;
  const d = 0.5 ** (stepS / halfLifeS);
  for (let i = closes.length - 1; i > 0; i--, k *= d) {
    const a = closes[i - 1]!,
      b = closes[i]!;
    if (!(a > 0) || !(b > 0)) continue;
    v += (k * Math.log(b / a) ** 2) / stepS;
    w += k;
  }
  return closes.length < 50 || w === 0 ? null : Math.max(floor, Math.sqrt(v / w));
}
export interface QuoteCfg {
  /** half of the normal distance between our two prices */
  halfSpread: number;
  /** how many seconds of price movement a faster trader may be ahead of us */
  staleS: number;
  /** most that the staleness may add to half of the spread, so that offers stay usable for people in wild moments */
  maxPick: number;
  /** size of one quote in dollars at risk */
  sizeUsd: number;
  /** most the bot may lose in one round */
  maxRoundLossUsd: number;
  /** how much a full one-sided position moves the price */
  skew: number;
  levels: number;
  levelStep: number;
  /** no quotes when less time than this is left */
  stopS: number;
  minPrice: number;
  maxPrice: number;
}
export const DEFAULT_QUOTES: QuoteCfg = {
  halfSpread: 0.01,
  staleS: 0.5,
  maxPick: 0.015,
  sizeUsd: 120,
  maxRoundLossUsd: 600,
  skew: 0.06,
  levels: 3,
  levelStep: 0.012,
  stopS: 60,
  minPrice: 0.005,
  maxPrice: 0.97,
};
/** price (dollars per share, cents grid of 0.1) and shares the bot BUYS of each side. Buying "SOL wins" at 0.48 is the same as selling "BTC wins" at 0.52. */
export interface Quote {
  outcome: 0 | 1;
  price: number;
  shares: number;
}
/** `yes`,`no` = shares the bot holds, `spent` = net dollars it paid in this round. */
export function quotes(
  p: number,
  sd: number,
  sigma: number,
  st: RoundState,
  pos: { yes: number; no: number; spent: number },
  c: QuoteCfg,
): { quotes: Quote[]; mid: number; half: number } {
  if (st.left <= c.stopS) return { quotes: [], mid: p, half: 0 };
  const z = sd > 0 ? st.lead / sd : 0;
  const L = st.len ?? W,
    share = st.left <= W ? st.left / W : st.left <= L ? 1 : Math.max(0.1, (L + W - st.left) / W);
  /* part of a price move that still changes the result */
  const pick = sd > 0 ? (share * normPdf(z) * sigma * Math.sqrt(c.staleS)) / sd : 0; // how far the fair price moves while our quote is stale
  const half = c.halfSpread + Math.min(pick, c.maxPick);
  const net = pos.yes - pos.no;
  const inv = Math.max(-1, Math.min(1, net / Math.max(1, c.maxRoundLossUsd)));
  const mid = Math.max(0.001, Math.min(0.999, p - c.skew * inv));
  const out: Quote[] = [];
  const g = (x: number) => Math.floor(x * 1000) / 1000;
  const worst = (y: number, n: number, sp: number) => sp - Math.min(y, n); // loss if the worse side wins
  for (const outcome of [0, 1] as const) {
    const fair = outcome === 0 ? mid : 1 - mid,
      own = outcome === 0 ? p : 1 - p;
    let y = pos.yes,
      n = pos.no,
      sp = pos.spent;
    for (let k = 0; k < c.levels; k++) {
      const price = g(
        Math.min(
          fair - Math.min(half, 0.6 * fair) /* a share worth 2 cents cannot carry a margin of 2.5 cents */,
          own - c.halfSpread / 2,
          c.maxPrice,
        ) -
          k * c.levelStep,
      );
      if (price < c.minPrice) break;
      /* a nearly decided round: the winner side stays at the highest price we pay, so holders can still sell */
      let shares = Math.floor(c.sizeUsd / Math.max(price, 0.2)); // never closer than half the normal margin to the true fair price, also with a skew
      const cost = (q: number) => worst(outcome === 0 ? y + q : y, outcome === 1 ? n + q : n, sp + q * price);
      while (shares > 0 && cost(shares) > c.maxRoundLossUsd) shares = Math.floor(shares / 2);
      if (shares * price < 1) break;
      out.push({ outcome, price, shares });
      if (outcome === 0) y += shares;
      else n += shares;
      sp += shares * price;
    }
  }
  return { quotes: out, mid, half };
}
