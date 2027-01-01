// Polymarket as a READ-ONLY source of politics and sports markets (owner, 2026-12-30, D-097, D-098). Nothing is ever sent there: no orders, no keys, no accounts.
// Two sources that must agree before a result counts: the public market list (Gamma) and the payout that is stored for good on the Polygon chain, read at a finalized block from at least two independent addresses.
// The records are turned into the shape of `ProviderCategory`, one record per market, so that every later step (rules, checks, fingerprint, payout) is the same as for the other source.
import { z } from 'zod';
import type { RequestScheduler } from './scheduler.js';
import { ProviderCategory } from './schemas.js';
import { log, redact } from '../redact.js';
const Raw = z.looseObject({
  id: z.string().regex(/^\d{1,12}$/),
  question: z.string(),
  description: z.string().nullish(),
  conditionId: z.string().regex(/^0x[0-9a-f]{62,64}$/i),
  outcomes: z.string(),
  outcomePrices: z.string().nullish(),
  startDate: z.string().nullish(),
  createdAt: z.string().nullish(),
  endDate: z.string().nullish(),
  closed: z.boolean(),
  closedTime: z.string().nullish(),
  active: z.boolean().nullish(),
  acceptingOrders: z.boolean().nullish(),
  bestBid: z.number().nullish(),
  bestAsk: z.number().nullish(),
  volume24hr: z.number().nullish(),
  negRisk: z.boolean().nullish(),
  version: z.string().nullish(),
  resolutionMechanism: z.string().nullish(),
  umaResolutionStatuses: z.string().nullish(),
  groupItemTitle: z.string().nullish(),
  sportsMarketType: z.string().nullish(),
  gameStartTime: z.string().nullish(),
  events: z.array(z.looseObject({ id: z.string().regex(/^\d{1,12}$/), title: z.string() })).nullish(),
});
export type PolyMarket = z.infer<typeof Raw>;
const Event = z.looseObject({ id: z.string().regex(/^\d{1,12}$/), title: z.string(), markets: z.array(z.unknown()) });
/** "polymarket-g-" = a game */
export const POLY_SLUG = /^polymarket-(g-)?(\d{1,12})-(\d{1,12})$/;
export const isPolySlug = (s: string): boolean => POLY_SLUG.test(s);
const list = (s: string | null | undefined): string[] => {
  try {
    const x: unknown = JSON.parse(s ?? '[]');
    return Array.isArray(x) ? x.map(String) : [];
  } catch {
    return [];
  }
};
/** "2026-12-29 15:39:46.496504+00" and ISO times; null when it is neither */
export const polyTime = (s: string | null | undefined): string | null => {
  const t = Date.parse((s ?? '').replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
/** The payout [Yes, No] in millionths as Polygon stores it; null = no result there yet. */
export type ChainPayout = [number, number] | null;
/** One Gamma market as a provider record. `chain` = what Polygon says (undefined = not asked). RESOLVED needs both: closed with a clear answer AND a payout on the chain; whether the two agree is judged by src/resolver/evaluate.ts. */
export function toCategory(m: PolyMarket, eventId: string, title: string, chain?: ChainPayout): ProviderCategory {
  const names = list(m.outcomes),
    prices = list(m.outcomePrices).map(Number),
    clear =
      prices.length === 2 && prices.every((p) => p === 0 || p === 1 || p === 0.5) && prices[0]! + prices[1]! === 1;
  const when = polyTime(m.closedTime),
    done = m.closed && clear && !!chain && !!when,
    starts = polyTime(m.startDate) ?? polyTime(m.createdAt) ?? '',
    ends = polyTime(m.endDate) ?? '';
  const st = (p: number) => (p === 1 ? 'WON' : p === 0 ? 'LOST' : 'DRAW'),
    offer = (p: number | null | undefined) => (typeof p === 'number' && p > 0 && p < 1 ? { price: p } : null);
  return ProviderCategory.parse({
    id: Number(eventId),
    slug: `polymarket-${eventId}-${m.id}`,
    source: 'polymarket',
    title,
    description: m.description ?? '',
    status: done ? 'RESOLVED' : 'OPEN',
    marketVariant: 'DEFAULT',
    /* decided by the UMA process, not by the company alone */
    resolutionProvider:
      m.resolutionMechanism === 'oracle' ? 'THREE_PO' : `polymarket:${m.resolutionMechanism ?? 'unknown'}`,
    startsAt: starts,
    endsAt: ends,
    publishedAt: starts || null,
    isNegRisk: m.negRisk === true,
    tags: [{ id: '1', name: 'Politics' }],
    markets: [
      {
        id: Number(m.id),
        title: m.groupItemTitle || m.question,
        question: m.question,
        description: m.description,
        status: done ? 'RESOLVED' : m.closed ? 'CLOSED' : 'REGISTERED',
        tradingStatus: m.closed ? 'CLOSED' : 'OPEN',
        conditionId: m.conditionId,
        resolvedAt: done ? when : null,
        volume24h: m.volume24hr ?? 0,
        ...(chain ? { chainPayout: chain } : {}),
        outcomes: [0, 1].map((i) => ({
          name: names.length === 2 ? names[i]! : '?',
          indexSet: i + 1,
          settlementStatus: done ? st(prices[i]!) : null,
          payoutPerShare: done ? prices[i]! : null,
          bestBid: i === 0 ? offer(m.bestBid) : null,
          bestAsk: i === 0 ? offer(m.bestAsk) : null,
        })),
      },
    ],
  });
}
/** the same id is written with 62 or 64 digits */
export const conditionKey = (c: string): string => c.toLowerCase().replace(/^0x/, '').padEnd(64, '0');
type Ev = {
  title?: string;
  volume24hr?: unknown;
  live?: unknown;
  ended?: unknown;
  period?: unknown;
  score?: unknown;
  series?: { title?: unknown }[] | null;
};
/** the name of the competition, without the year ("NBA 2026" -> "NBA") */
const leagueOf = (e: Ev | undefined): string => {
  const t = e?.series?.[0]?.title;
  return (
    (typeof t === 'string'
      ? t
          .replace(/\s*\b20\d\d(?:[-/]\d{2,4})?\b\s*/g, ' ')
          .trim()
          .slice(0, 40)
      : '') || 'Sports'
  );
};
/** the pages "A vs. B" and "A vs. B - More Markets" are about the same game */
const gameTitle = (t: string): string => t.replace(/\s+-\s+More Markets$/i, '');
const GAME_TYPES: Record<string, string> = { moneyline: 'SPORTS_MONEYLINE', spreads: 'SPORTS_SPREADS' };
/** One game ("who wins", the spread, or "will X win" where a draw is possible) as a provider record. The score is only shown, never used for a result. A game that ended without a normal result may pay a last fair price: then the list and the chain must say the same number. */
export function toGame(m: PolyMarket, chain?: ChainPayout): ProviderCategory {
  const e = m.events?.[0] as (Ev & { id: string }) | undefined,
    start = polyTime(m.gameStartTime);
  if (!e || !start || !GAME_TYPES[m.sportsMarketType ?? '']) throw new Error('not a game');
  const title = gameTitle(String(e.title)),
    c = toCategory(m, e.id, title, chain) as any,
    k = c.markets[0],
    prices = list(m.outcomePrices).map(Number),
    when = polyTime(m.closedTime);
  if (
    c.status !== 'RESOLVED' &&
    m.closed &&
    chain &&
    when &&
    prices.length === 2 &&
    prices.every((p, i) => p >= 0 && p <= 1 && Math.round(p * 1e6) === chain[i])
  ) {
    c.status = 'RESOLVED';
    Object.assign(k, { status: 'RESOLVED', resolvedAt: when });
    k.outcomes.forEach((o: any, i: number) => {
      o.payoutPerShare = chain[i]! / 1e6;
      o.settlementStatus =
        chain[i] === 1_000_000 ? 'WON' : chain[i] === 0 ? 'LOST' : chain[i] === 500_000 ? 'DRAW' : 'PARTIAL';
    });
  }
  k.marketType = GAME_TYPES[m.sportsMarketType!];
  /* the score is in the order of the title; the first side of a spread may be the second team */
  const swapped =
    m.sportsMarketType === 'spreads' &&
    !title
      .replace(/^[^:]*: /, '')
      .toLowerCase()
      .startsWith((list(m.outcomes)[0] ?? '?').toLowerCase());
  const sc = typeof e.score === 'string' ? /^(\d{1,3})-(\d{1,3})$/.exec(e.score) : null;
  const open = Date.parse(c.publishedAt ?? c.startsAt);
  return ProviderCategory.parse({
    ...c,
    slug: `polymarket-g-${e.id}-${m.id}`,
    marketVariant: 'POLY_GAME',
    league: leagueOf(e),
    publishedAt: Number.isFinite(open) ? new Date(open).toISOString() : null,
    startsAt: start,
    endsAt: new Date(Date.parse(start) + 3 * 3_600_000).toISOString(),
    tags: [{ id: '4', name: 'Sports' }],
    volume24h: Number(e.volume24hr) || m.volume24hr || 0,
    variantDetails: {
      sports: {
        scoreboard:
          e.live === true || e.ended === true
            ? {
                isLive: e.live === true && e.ended !== true,
                finished: e.ended === true,
                period: typeof e.period === 'string' ? e.period : null,
                sides: sc ? (swapped ? [Number(sc[2]), Number(sc[1])] : [Number(sc[1]), Number(sc[2])]) : null,
              }
            : null,
      },
    },
  });
}
/** a text that names the source is not ours to show */
const NAMES_SOURCE = /polymarket|kalshi|predict\.fun/i;
const priced = (m: PolyMarket, minVolume: number): boolean =>
  !m.closed &&
  m.active !== false &&
  m.acceptingOrders === true &&
  (m.version === 'v1' || m.version === 'v2') &&
  m.resolutionMechanism === 'oracle' &&
  list(m.umaResolutionStatuses).length === 0 &&
  list(m.outcomes).length === 2 &&
  (m.volume24hr ?? 0) >= minVolume &&
  typeof m.bestBid === 'number' &&
  typeof m.bestAsk === 'number' &&
  m.bestAsk - m.bestBid <= 0.05 &&
  !NAMES_SOURCE.test(`${m.question} ${m.description ?? ''}`);
/** Trending (D-098): every subject counts, war and death included (owner). */
export const listableTrend = (m: PolyMarket, minVolume = 500): boolean =>
  priced(m, minVolume) && list(m.outcomes).join() === 'Yes,No';
export const listableGame = (m: PolyMarket, minVolume = 500): boolean =>
  priced(m, minVolume) &&
  (m.sportsMarketType === 'moneyline' || (m.sportsMarketType === 'spreads' && /^Spread: /.test(m.question))) &&
  !!polyTime(m.gameStartTime) &&
  !!m.events?.length;
/** What is trending: one record per market that may be offered, and which event every linked market id belongs to (also of markets that are not offered). */
export interface PolyTrend {
  cats: ProviderCategory[];
  eventOf: Map<string, string>;
}
/** Counting posts and betting on odds are games about the source itself, and a text that names the source is not ours to show. */
const UNWANTED = /\b(tweets?|truth social|posts?|odds|polymarket|kalshi|say|says|mention\w*)\b/i;
/** Worth offering at all? (Subject, dates and price are checked again in src/beta/events.ts.) */
export function listable(m: PolyMarket, minVolume = 500): boolean {
  return (
    !m.closed &&
    m.active !== false &&
    m.acceptingOrders === true &&
    (m.version === 'v1' || m.version === 'v2') &&
    m.resolutionMechanism === 'oracle' &&
    list(m.umaResolutionStatuses).length === 0 &&
    list(m.outcomes).join() === 'Yes,No' &&
    (m.volume24hr ?? 0) >= minVolume &&
    typeof m.bestBid === 'number' &&
    typeof m.bestAsk === 'number' &&
    m.bestAsk - m.bestBid <= 0.05 &&
    !UNWANTED.test(`${m.question} ${m.description ?? ''}`)
  );
}

// ---- Polygon
export const POLYGON_URLS = [
  'https://polygon.drpc.org',
  'https://gateway.tenderly.co/public/polygon',
  'https://rpc-mainnet.matic.quiknode.pro',
  'https://137.rpc.thirdweb.com',
] as const;
const CTF = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045',
  MODULES: Record<string, string> = {
    '01': '0x1000008dD9001B968442c1000017eaE6E0dA00Ba',
    '02': '0x200000900045e3B6259600682756002200028933',
  };
const word = (h: string, i: number): bigint => BigInt(`0x${h.slice(2 + i * 64, 66 + i * 64)}`);
/** The calls for one market and how to read their answers. "v1": Conditional Tokens (denominator, two numerators). "v2": getResult(bytes31) of the module named by the first byte. Throws on anything unexpected. */
export function payoutCalls(
  version: string,
  conditionId: string,
): { calls: { to: string; data: string }[]; read: (r: string[]) => ChainPayout } {
  const c = conditionId.slice(2).toLowerCase(),
    num = (x: bigint, d: bigint): number => {
      if (x > d || (x * 1_000_000n) % d !== 0n) throw new Error('payout is not exact');
      return Number((x * 1_000_000n) / d);
    };
  const both = (a: bigint, b: bigint, d: bigint): ChainPayout => {
    if (a + b !== d) throw new Error('payouts do not add up');
    return [num(a, d), num(b, d)];
  };
  if (version === 'v1' && c.length === 64)
    return {
      calls: [`0xdd34de67${c}`, `0x0504c814${c}${'0'.repeat(64)}`, `0x0504c814${c}${'0'.repeat(63)}1`].map((data) => ({
        to: CTF,
        data,
      })),
      read: (r) => {
        if (r.length !== 3 || !/^0x[0-9a-f]{64}$/.test(r[0]!)) throw new Error('unexpected answer');
        const d = word(r[0]!, 0);
        if (d === 0n) return null;
        if (!/^0x[0-9a-f]{64}$/.test(r[1]!) || !/^0x[0-9a-f]{64}$/.test(r[2]!)) throw new Error('unexpected answer');
        return both(word(r[1]!, 0), word(r[2]!, 0), d);
      },
    };
  const to = MODULES[c.slice(0, 2)];
  if (version === 'v2' && to && (c.length === 62 || (c.length === 64 && c.endsWith('00'))))
    return {
      calls: [{ to, data: `0xe4939c77${c.padEnd(64, '0')}` }],
      read: (r) => {
        const h = r[0] ?? '';
        if (!/^0x([0-9a-f]{64}){2,4}$/.test(h) || word(h, 0) !== 32n) throw new Error('unexpected answer');
        const n = word(h, 1);
        if (n === 0n) return null;
        if (n !== 2n || h.length !== 2 + 4 * 64) throw new Error('unexpected answer');
        return both(word(h, 2), word(h, 3), 1_000_000n);
      },
    };
  throw new Error(`no way to check a market of version '${version}'`);
}
export class PolygonPayouts {
  /** a stored payout never changes */
  private readonly known = new Map<string, [number, number]>();
  constructor(
    private readonly urls: readonly string[] = POLYGON_URLS,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}
  private async ask(url: string, q: ReturnType<typeof payoutCalls>): Promise<ChainPayout> {
    const r = await Promise.all(
      q.calls.map(async (c) => {
        const a = await this.fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [c, 'finalized'] }),
          signal: AbortSignal.timeout(8000),
        });
        if (!a.ok) throw new Error(`HTTP ${a.status}`);
        const j = (await a.json()) as { result?: unknown; error?: unknown };
        if (typeof j.result !== 'string' || j.error) throw new Error('no result');
        return j.result;
      }),
    );
    return q.read(r);
  }
  /** Two addresses must give the same answer and none may give another one; otherwise it throws, and the caller waits. */
  async payout(version: string, conditionId: string): Promise<ChainPayout> {
    const k = conditionId.toLowerCase(),
      hit = this.known.get(k);
    if (hit) return hit;
    const q = payoutCalls(version, conditionId);
    const got = (await Promise.allSettled(this.urls.map((u) => this.ask(u, q)))).flatMap((r) =>
      r.status === 'fulfilled' ? [r.value] : [],
    );
    if (got.length < 2) throw new Error(`Polygon: only ${got.length} of ${this.urls.length} addresses answered`);
    /* one address may be a few seconds behind: "no result" next to a result means wait */
    if (got.some((x) => x === null)) return null;
    const a = got[0]!;
    if (got.some((x) => x![0] !== a[0] || x![1] !== a[1]))
      throw new Error('Polygon: the addresses contradict each other');
    this.known.set(k, a);
    return a;
  }
}
/** Read-only client; every Gamma request goes through a RequestScheduler of its own. */
export class PolymarketClient {
  private open_: { at: number; v: ProviderCategory[] } | null = null;
  private readonly trend_ = new Map<string, { at: number; v: PolyTrend }>();
  constructor(
    private readonly sched: Pick<RequestScheduler, 'get'>,
    private readonly chain: Pick<PolygonPayouts, 'payout'>,
    private readonly now: () => number = Date.now,
  ) {}
  /** one market, always fresh; the chain is asked only when Polymarket has closed it */
  async category(slug: string): Promise<ProviderCategory> {
    const x = POLY_SLUG.exec(slug);
    if (!x) throw new Error('not a Polymarket record');
    if (x[1]) {
      const m = await this.one(`id=${x[3]}`);
      if (!m || m.id !== x[3] || m.events?.[0]?.id !== x[2]) throw new Error('another market came back');
      return toGame(m, m.closed ? await this.chain.payout(m.version ?? '', m.conditionId) : undefined);
    }
    const m = Raw.parse(await this.sched.get(`/markets/${x[3]}`));
    if (m.id !== x[3]) throw new Error('another market came back');
    return toCategory(
      m,
      x[2]!,
      m.question,
      m.closed ? await this.chain.payout(m.version ?? '', m.conditionId) : undefined,
    );
  }
  /** The list shows open markets unless closed ones are asked for. */
  private async one(q: string): Promise<PolyMarket | null> {
    for (const more of ['', '&closed=true']) {
      const r = z.array(z.unknown()).parse(await this.sched.get(`/markets?${q}${more}`));
      if (r.length > 1) throw new Error('more than one market came back');
      if (r.length) return Raw.parse(r[0]);
    }
    return null;
  }
  /** The market behind an id that another source has stored for its own market; null = there is none, or it is over. */
  async byCondition(id: string): Promise<ProviderCategory | null> {
    if (!/^0x[0-9a-f]{64}$/i.test(id)) return null;
    const m = await this.one(`condition_ids=${id}`);
    if (
      !m ||
      m.closed ||
      conditionKey(m.conditionId) !== conditionKey(id) ||
      !m.events?.length ||
      m.resolutionMechanism !== 'oracle' ||
      NAMES_SOURCE.test(`${m.question} ${m.description ?? ''}`)
    )
      return null;
    return GAME_TYPES[m.sportsMarketType ?? '']
      ? toGame(m)
      : m.sportsMarketType
        ? null
        : toCategory(m, m.events[0]!.id, m.events[0]!.title);
  }
  /** The most traded markets of the last 24 hours; read at most every 4 minutes. */
  async trending(g: 'sports' | 'politics'): Promise<PolyTrend> {
    const hit = this.trend_.get(g);
    if (hit && this.now() - hit.at < 240_000) return hit.v;
    const v: PolyTrend = { cats: [], eventOf: new Map() };
    let bad = 0;
    const take = (raw: unknown, eventId: string | null, f: (m: PolyMarket) => ProviderCategory | null) => {
      const m = Raw.safeParse(raw);
      if (!m.success) {
        bad++;
        return;
      }
      const id = eventId ?? m.data.events?.[0]?.id;
      if (id) v.eventOf.set(conditionKey(m.data.conditionId), id);
      try {
        const c = f(m.data);
        if (c) v.cats.push(c);
      } catch (err) {
        bad++;
        log('warn', `polymarket ${m.data.id}: ${redact(err).slice(0, 120)}`);
      }
    };
    if (g === 'sports')
      for (const type of ['moneyline', 'spreads'])
        for (const offset of [0, 100]) {
          const page = z
            .array(z.unknown())
            .parse(
              await this.sched.get(
                `/markets?closed=false&active=true&sports_market_types=${type}&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
              ),
            );
          for (const x of page) take(x, null, (m) => (listableGame(m) ? toGame(m) : null));
          if (page.length < 100) break;
        }
    else
      for (const offset of [0, 50, 100]) {
        const page = z
          .array(z.unknown())
          .parse(
            await this.sched.get(
              `/events?closed=false&active=true&tag_slug=politics&order=volume24hr&ascending=false&limit=50&offset=${offset}`,
            ),
          );
        for (const raw of page) {
          const e = Event.safeParse(raw);
          if (!e.success) {
            bad++;
            continue;
          }
          const vol = Number((e.data as Ev).volume24hr) || 0;
          for (const y of e.data.markets)
            take(y, e.data.id, (m) =>
              listableTrend(m)
                ? ProviderCategory.parse({ ...toCategory(m, e.data.id, e.data.title), volume24h: vol })
                : null,
            );
        }
        if (page.length < 50) break;
      }
    if (bad) log('info', `polymarket: ${bad} record(s) in an unknown form left out`);
    this.trend_.set(g, { at: this.now(), v });
    return v;
  }
  /** the most traded politics markets, one record each; read at most every 10 minutes (the lists are large) */
  async open(): Promise<ProviderCategory[]> {
    if (this.open_ && this.now() - this.open_.at < 600_000) return this.open_.v;
    const v: ProviderCategory[] = [];
    let bad = 0;
    for (const offset of [0, 50, 100]) {
      const page = z
        .array(z.unknown())
        .parse(
          await this.sched.get(
            `/events?closed=false&active=true&tag_slug=politics&order=volume24hr&ascending=false&limit=50&offset=${offset}`,
          ),
        );
      for (const raw of page) {
        const e = Event.safeParse(raw);
        if (!e.success) {
          bad++;
          continue;
        }
        for (const y of e.data.markets) {
          const m = Raw.safeParse(y);
          if (!m.success) {
            bad++;
            continue;
          }
          if (listable(m.data))
            try {
              v.push(toCategory(m.data, e.data.id, e.data.title));
            } catch (err) {
              bad++;
              log('warn', `polymarket ${m.data.id}: ${redact(err).slice(0, 120)}`);
            }
        }
      }
      if (page.length < 50) break;
    }
    if (bad) log('info', `polymarket: ${bad} record(s) in an unknown form left out`);
    this.open_ = { at: this.now(), v };
    return v;
  }
}
