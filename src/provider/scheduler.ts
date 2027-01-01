import { log, redact } from '../redact.js';

export interface SchedulerOptions {
  baseUrl: string;
  apiKey?: string;
  /** Shared general budget (requests/minute). Provider allows 250; we default to a conservative 150. */
  rpm: number;
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** Consecutive failed requests before the breaker opens. */
  breakerThreshold?: number;
  breakerCooldownMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
}

export class ProviderError extends Error {
  constructor(
    msg: string,
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(redact(msg));
  }
}
export class ProviderOutage extends ProviderError {
  constructor(msg: string) {
    super(msg, undefined, true);
  }
}

export interface RateLimitState {
  limit?: number;
  remaining?: number;
  resetSeconds?: number;
  observedAt: number;
}

/**
 * The only component allowed to call the provider. Serializes requests, enforces the shared budget with
 * even spacing, de-duplicates identical in-flight requests, honours 429 (Retry-After if present, else
 * RateLimit-Reset), backs off with jitter on 5xx/network errors, and opens a breaker on a sustained outage.
 */
/** Node's fetch reports every network failure as a bare 'TypeError: fetch failed'; the real reason (ENOTFOUND, ETIMEDOUT, ECONNRESET, ...) is in `cause`. Keep it so an outage can be diagnosed from the log. */
export function errWithCause(e: unknown): string {
  const c = (e as { cause?: { code?: string; message?: string } } | undefined)?.cause;
  const extra = c ? ` [cause: ${c.code ?? c.message ?? 'unknown'}]` : '';
  return `${String(e)}${extra}`;
}
export class RequestScheduler {
  private readonly o: Required<Omit<SchedulerOptions, 'apiKey'>> & { apiKey?: string };
  private chain: Promise<unknown> = Promise.resolve();
  private nextSlot = 0;
  private inflight = new Map<string, Promise<unknown>>();
  private consecutiveFailures = 0;
  private breakerOpenUntil = 0;
  lastRateLimit: RateLimitState | null = null;
  stats = { requests: 0, retries: 0, rateLimited: 0, deduped: 0, failures: 0 };
  /** Provider requests attributed to a caller-supplied tag (e.g. a market id). Counts every HTTP attempt. */
  byTag = new Map<string, number>();

  constructor(opts: SchedulerOptions) {
    this.o = {
      maxAttempts: 5,
      baseBackoffMs: 1000,
      maxBackoffMs: 60_000,
      breakerThreshold: 5,
      breakerCooldownMs: 60_000,
      fetchImpl: fetch,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => Date.now(),
      random: Math.random,
      ...opts,
    };
    if (!(this.o.rpm > 0)) throw new Error('rpm must be > 0');
  }

  /** GET a JSON path. Identical concurrent calls share one provider request. */
  get<T = unknown>(path: string, tag?: string): Promise<T> {
    const hit = this.inflight.get(path);
    if (hit) {
      this.stats.deduped++;
      return hit as Promise<T>;
    }
    const p = this.enqueue(() => this.run<T>(path, tag)).finally(() => this.inflight.delete(path));
    this.inflight.set(path, p);
    return p;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async pace(): Promise<void> {
    const spacing = 60_000 / this.o.rpm;
    const now = this.o.now();
    const at = Math.max(now, this.nextSlot);
    this.nextSlot = at + spacing;
    if (at > now) await this.o.sleep(at - now);
    // Header monitor: when the provider says we are nearly out of budget, wait for the window to reset.
    const rl = this.lastRateLimit;
    if (
      rl?.remaining !== undefined &&
      rl.limit &&
      rl.remaining <= Math.max(2, Math.floor(rl.limit * 0.05)) &&
      rl.resetSeconds !== undefined
    ) {
      const waitMs = rl.resetSeconds * 1000 + 250 - (this.o.now() - rl.observedAt);
      if (waitMs > 0) {
        log('warn', `provider budget nearly exhausted (remaining=${rl.remaining}); waiting ${Math.round(waitMs)}ms`);
        await this.o.sleep(waitMs);
      }
      this.lastRateLimit = null;
    }
  }

  private async run<T>(path: string, tag?: string): Promise<T> {
    if (this.o.now() < this.breakerOpenUntil)
      throw new ProviderOutage(`circuit open until ${new Date(this.breakerOpenUntil).toISOString()}`);
    let lastErr: unknown;
    for (let attempt = 1; attempt <= this.o.maxAttempts; attempt++) {
      await this.pace();
      this.stats.requests++;
      if (tag) this.byTag.set(tag, (this.byTag.get(tag) ?? 0) + 1);
      try {
        const res = await this.o.fetchImpl(this.o.baseUrl + path, {
          headers: this.o.apiKey ? { 'x-api-key': this.o.apiKey } : {},
        });
        this.observe(res);
        if (res.status === 429) {
          this.stats.rateLimited++;
          const waitMs = this.retryDelay(res, attempt);
          lastErr = new ProviderError('HTTP 429', 429, true);
          log('warn', `429 on ${path}; waiting ${Math.round(waitMs)}ms (attempt ${attempt})`);
          await this.o.sleep(waitMs);
          this.stats.retries++;
          continue;
        }
        if (res.status >= 500) throw new ProviderError(`HTTP ${res.status}`, res.status, true);
        if (!res.ok) {
          this.consecutiveFailures = 0;
          throw new ProviderError(`HTTP ${res.status} for ${path}`, res.status, false);
        }
        const body = (await res.json()) as T;
        this.consecutiveFailures = 0;
        return body;
      } catch (e) {
        if (e instanceof ProviderError && !e.retryable) throw e;
        lastErr = e;
        this.consecutiveFailures++;
        this.stats.failures++;
        if (this.consecutiveFailures >= this.o.breakerThreshold) {
          this.breakerOpenUntil = this.o.now() + this.o.breakerCooldownMs;
          throw new ProviderOutage(
            `provider outage: ${this.consecutiveFailures} consecutive failures (${redact(errWithCause(e))})`,
          );
        }
        if (attempt < this.o.maxAttempts) {
          this.stats.retries++;
          await this.o.sleep(this.backoff(attempt));
        }
      }
    }
    throw lastErr instanceof ProviderError
      ? lastErr
      : new ProviderError(`request failed after retries: ${redact(lastErr)}`, undefined, true);
  }

  private backoff(attempt: number): number {
    const exp = Math.min(this.o.maxBackoffMs, this.o.baseBackoffMs * 2 ** (attempt - 1));
    return Math.floor(exp / 2 + this.o.random() * (exp / 2)); // equal jitter
  }

  private retryDelay(res: Response, attempt: number): number {
    const ra = res.headers.get('Retry-After');
    let ms: number | null = null;
    if (ra) {
      const secs = Number(ra);
      if (Number.isFinite(secs)) ms = secs * 1000;
      else {
        const t = Date.parse(ra);
        if (!Number.isNaN(t)) ms = Math.max(0, t - this.o.now());
      }
    }
    if (ms === null) {
      const reset = Number(res.headers.get('RateLimit-Reset'));
      ms = Number.isFinite(reset) && reset > 0 ? reset * 1000 : this.backoff(attempt);
    }
    return Math.min(this.o.maxBackoffMs, ms + this.o.random() * 1000);
  }

  private observe(res: Response): void {
    const n = (h: string) => {
      const v = res.headers.get(h);
      return v === null || v === '' ? undefined : Number(v);
    };
    const limit = n('RateLimit-Limit'),
      remaining = n('RateLimit-Remaining'),
      resetSeconds = n('RateLimit-Reset');
    if (limit !== undefined || remaining !== undefined)
      this.lastRateLimit = { limit, remaining, resetSeconds, observedAt: this.o.now() };
  }
}
