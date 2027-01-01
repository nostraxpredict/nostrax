/** Exact decimal comparison for prices (strings or JS numbers via their shortest decimal form). No float arithmetic. */
function parts(x: string | number): { neg: boolean; int: bigint; frac: string } {
  const s =
    typeof x === 'number'
      ? Number.isFinite(x)
        ? String(x)
        : (() => {
            throw new Error('non-finite price');
          })()
      : x.trim();
  if (/e/i.test(s)) throw new Error(`exponent notation not supported: ${s}`);
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`not a decimal: ${s}`);
  return { neg: m[1] === '-', int: BigInt(m[2]!), frac: m[3] ?? '' };
}
export function cmpDecimal(a: string | number, b: string | number): -1 | 0 | 1 {
  const x = parts(a),
    y = parts(b);
  const w = Math.max(x.frac.length, y.frac.length);
  const sx = BigInt((x.neg ? '-' : '') + x.int.toString() + x.frac.padEnd(w, '0'));
  const sy = BigInt((y.neg ? '-' : '') + y.int.toString() + y.frac.padEnd(w, '0'));
  return sx < sy ? -1 : sx > sy ? 1 : 0;
}

export type TieRule = 'SPLIT_50_50' | 'UP' | 'DOWN';
/** Exact up/down payout. Outcome order: [Up, Down]. Tie payout is the immutable rule fixed before trading. */
export function decideUpDown(start: string | number, end: string | number, tieRule: TieRule): [number, number] {
  const c = cmpDecimal(end, start);
  if (c > 0) return [1_000_000, 0];
  if (c < 0) return [0, 1_000_000];
  return tieRule === 'SPLIT_50_50' ? [500_000, 500_000] : tieRule === 'UP' ? [1_000_000, 0] : [0, 1_000_000];
}

/** Provider payoutPerShare -> exact integer micro-units, or null if it is not exactly representable. */
export function toMicro(x: unknown): number | null {
  if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 1) return null;
  const r = Math.round(x * 1_000_000);
  return Math.abs(x * 1_000_000 - r) <= 1e-6 ? r : null;
}
