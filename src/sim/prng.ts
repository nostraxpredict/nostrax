// Seeded PRNG (mulberry32): every simulation is reproducible from (scenario, seed).
export class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0;
  }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  uniform(a: number, b: number) {
    return a + (b - a) * this.next();
  }
  normal(): number {
    const u = Math.max(this.next(), 1e-12),
      v = this.next();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  lognormal(median: number, sigma: number) {
    return median * Math.exp(sigma * this.normal());
  }
  exp(rate: number) {
    return -Math.log(Math.max(this.next(), 1e-12)) / rate;
  }
  poisson(lambda: number) {
    if (lambda <= 0) return 0;
    if (lambda > 30) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * this.normal()));
    let L = Math.exp(-lambda),
      k = 0,
      p = 1;
    do {
      k++;
      p *= this.next();
    } while (p > L);
    return k - 1;
  }
  bool(p: number) {
    return this.next() < p;
  }
  pick<T>(a: T[]): T {
    return a[Math.floor(this.next() * a.length)]!;
  }
}
