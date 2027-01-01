// Sports and politics markets of the beta (D-095). Unlike the 5-minute rounds these are NOT decided by an oracle contract: the result comes from Predict.fun or, for politics, Polymarket plus the Polygon chain (all read-only), passes the fail-closed checks of src/resolver/evaluate.ts and is recorded with OUR result key. The page says so.
// One market per group is open for new trades (politics: up to `max.politics`, each about another event); when its trading ends, the next one is listed. Showing a market costs nothing: the first trade opens it on the contract.
import type { ProviderCategory } from '../provider/schemas.js';
import { normalizeCategory } from '../adapters/index.js';
import { metadataHash, type MarketSpec } from '../market/model.js';
import type { ListedRules } from '../market/listed.js';
import { inGameOf, rulesFromSpec, withInGame } from '../market/sports.js';
import { ListedRunner, slugsOf, type StoredDecision } from '../rounds/listedRunner.js';
import type { RoundView } from '../rounds/runner.js';
import { log, redact } from '../redact.js';
import type { EventMarket } from './markets.js';
import type { BetaApp } from './app.js';
import { twinOf } from '../resolver/evaluate.js';
import { isSpread, merge, partName, rank, spreadText, usable, type Both, type Pick, type Topic } from './trending.js';
export type Group = 'sports' | 'politics';
export interface StoredEvent {
  id: string;
  key: string;
  grp: Group;
  spec: MarketSpec;
  rules: ListedRules;
  listedS: number;
}
export interface Provider {
  /** one record, always fresh */
  category(slug: string): Promise<ProviderCategory>;
  /** open records of a group */
  open(g: Group): Promise<ProviderCategory[]>;
  /** what is trending on both sites (D-098) */
  trending?(g: Group): Promise<Both>;
  /** the same market on the other site */
  byCondition?(id: string): Promise<ProviderCategory | null>;
  /** order book of the first side: middle price and the source's time stamp (only for measuring) */
  book?(marketId: string): Promise<{ mid: number | null; atMs: number | null }>;
}
export interface EventsCfg {
  app: BetaApp;
  provider: Provider;
  store: {
    loadEvents(nowS: number): Promise<StoredEvent[]>;
    addEvent(e: StoredEvent): Promise<void>;
    /** takes an untraded market out of our records */
    removeEvent?(id: string): Promise<boolean>;
    saveDecision(id: string, d: StoredDecision): Promise<void>;
    loadDecision(id: string): Promise<StoredDecision | null>;
    holders(id: string): Promise<string[]>;
  };
  chain: {
    readRounds(ids: string[]): Promise<Map<string, RoundView>>;
    resolve(v: { id: string; payoutYes: number }[]): Promise<void>;
    payOut(id: string, users: string[]): Promise<void>;
  };
  /** lists what is trending on both sites instead of one market at a time; `look` only writes the list to the log */ trend?: {
    /** questions and games at the same time */
    max: Record<Group, number>;
    /** dates or names of one question (default 5) */
    parts?: number;
    /** all open markets of a group (default: no limit) */
    cap?: Record<Group, number>;
    look?: boolean;
    everyS?: number;
    /** an untraded market stays at least this long */
    minStayS?: number;
    /** accounts whose waiting orders do not keep a market open */
    own?: ReadonlySet<string>;
  };
  groups: readonly Group[];
  /** provider market id to list instead of the automatic choice */
  pin?: Partial<Record<Group, string>>;
  /** market types that may be listed as sports (launch scope: NBA) */
  league?: (s: MarketSpec) => boolean;
  /** open markets at the same time (default 1) */
  max?: Partial<Record<Group, number>>;
  pollS?: number;
  now?: () => number;
  /** new NBA games stay open for trades during the game: at most `max` such games at the same time */ inGame?: {
    max: number;
    tradeS?: number;
    resultAfterS?: number;
    /** smallest time between listing and start (default 30 min) */
    minLeadS?: number;
  };
  /** only measure how fresh the prices of games being played are (no trades, no offers) */
  watch?: boolean;
}
const DAY = 86_400,
  secs = (iso: string) => Math.floor(Date.parse(iso) / 1000);
/** A politics market is picked by itself only when its subject is harmless; anything about violence, death or illness is never listed without a person choosing it. */
const SENSITIVE =
  /\b(die|dies|dead|death|killed?|assassinat\w*|war|attack\w*|strikes?|invade\w*|invasion|nuclear|bomb\w*|missile\w*|terror\w*|hostage\w*|ceasefire|airstrikes?|military|troops|houthis?|sabotage|blockade|evacuat\w*|coup|custody|imprison\w*|jail\w*|indict\w*|genocide|ill|illness|health|cancer|hospital\w*|suicide|arrest\w*|rape\w*|abus\w*|shooting)\b/i;
/** middle of the provider's best offers for the first side; null = no two-sided price that is close enough together */
export function reference(
  cat: ProviderCategory | null | undefined,
  providerMarketId: string,
  maxGap = 0.1,
): number | null {
  const m = cat?.markets.find((x) => String(x.id) === providerMarketId);
  const o = m?.outcomes.find((x) => x.indexSet === 1) as
      { bestBid?: { price?: number } | null; bestAsk?: { price?: number } | null } | undefined,
    b = o?.bestBid?.price,
    a = o?.bestAsk?.price;
  return typeof a === 'number' && typeof b === 'number' && b > 0 && a < 1 && a > b && a - b <= maxGap
    ? (a + b) / 2
    : null;
}
/** sites that disagree this much about a price: something has happened or it is not the same question; our market maker offers nothing */
const APART = 0.07;
/** The score of a game as our data source reports it, in the order of the market's two sides. For display only: a result is decided by src/resolver/evaluate.ts alone. */
export interface GameScore {
  live: boolean;
  finished: boolean;
  period: string | null;
  score: [number, number] | null;
}
export function gameScore(cat: ProviderCategory | null | undefined, spec: MarketSpec): GameScore | null {
  const b = (
    cat?.variantDetails as
      | {
          sports?: {
            scoreboard?: {
              isLive?: unknown;
              finished?: unknown;
              period?: unknown;
              score?: { teamId?: unknown; score?: unknown }[] | null;
            } | null;
          };
        }
      | null
      | undefined
  )?.sports?.scoreboard;
  if (!b || typeof b !== 'object') return null;
  const two = (b as { sides?: unknown }).sides;
  if (two !== undefined)
    return {
      live: b.isLive === true && b.finished !== true,
      finished: b.finished === true,
      period: typeof b.period === 'string' && /^[\w ./:-]{1,12}$/.test(b.period) ? b.period : null,
      score:
        Array.isArray(two) && two.length === 2 && two.every((v) => Number.isInteger(v))
          ? (two as [number, number])
          : null,
    };
  const teams = (spec.details['teams'] ?? []) as {
      abbreviation: string;
      providerTeamId: string;
      scoreTeamId?: string;
    }[],
    rows = Array.isArray(b.score) ? b.score : [];
  const of = (i: 0 | 1): number | null => {
    const abbr = String((spec.outcomes[i]?.ref as { team?: string } | undefined)?.team),
      t = teams.find((x) => x.abbreviation === abbr),
      v = t && rows.find((r) => String(r.teamId) === (t.scoreTeamId ?? t.providerTeamId))?.score;
    return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
  };
  const y = of(0),
    n = of(1);
  return {
    live: b.isLive === true && b.finished !== true,
    finished: b.finished === true,
    period: typeof b.period === 'string' && /^[\w ./:-]{1,12}$/.test(b.period) ? b.period : null,
    score: y === null || n === null ? null : [y, n],
  };
}
export function describe(e: StoredEvent): EventMarket {
  const s = e.spec,
    sports = s.category === 'SPORTS',
    line = isSpread(s) ? Number(s.details['line']) : null,
    label = (i: 0 | 1) => s.outcomes[i]!.label + (line === null ? '' : ` ${spreadText(i ? -line : line)}`),
    names = [label(0), label(1)] as const;
  const own = s.details['set'] as EventMarket['set'] | undefined,
    set = own ?? {
      key: /* seen by the page: does not name the source */ `${s.provider === 'polymarket' ? 'q' : 'p'}${s.providerCategoryId}`,
      title: String(s.details[sports ? 'gameTitle' : 'groupTitle'] ?? s.question),
      part: partName(s),
    };
  const at = (t: string) => `${new Date(t).toUTCString().slice(5, 22)} UTC`;
  const decided =
    'This result is NOT read from an oracle by the contract. Our server checks it and records it on Stellar with our own key. The contract then pays out; nobody can change a recorded result.';
  const g = inGameOf(s);
  const ends = g
    ? `Trading goes on during the game and ends when the game is over, at the latest ${at(new Date(g.untilS * 1000).toISOString())}. Waiting orders are removed when the game starts; during the game every order that would trade at once is held for a few seconds.`
    : `Trading ends ${at(s.timing.tradingCutoff)}${sports ? ', when the game starts' : ' or as soon as the answer is known'}.`;
  return {
    ...(sports ? { gameStartS: secs(s.timing.tradingCutoff), inGame: !!g } : {}),
    ...(sports
      ? { league: String(s.details['league'] ?? (s.details['sport'] === 'SOCCER' ? 'Soccer' : 'Sports')) }
      : {}),
    kind: 'event',
    group: e.grp,
    id: e.id,
    key: e.key,
    spec: s,
    rules: e.rules,
    listedS: e.listedS,
    cutoffS: e.rules.cutoff,
    voidAfterS: e.rules.voidAfter,
    set,
    ...(line === null ? {} : { line }),
    title: line === null ? s.question : `${set.title}: ${names[0]}`,
    question:
      line !== null
        ? `Does ${s.outcomes[line < 0 ? 0 : 1]!.label} win by ${Math.ceil(Math.abs(line))} or more?`
        : sports && names[0] !== 'Yes'
          ? 'Who wins the game?'
          : 'Will it happen?',
    names,
    rule: `${s.rulesText} ${decided} ${ends} Without a result, anybody can close the market 50/50 after ${at(new Date(e.rules.voidAfter * 1000).toISOString())}.`,
  };
}
/** The markets of a group that may be listed, best first. Only markets with a usable price: without one our market maker would offer nothing. Sports: the next game. Politics: priced, open question, decided within about four months. */
export function candidates(
  g: Group,
  cats: ProviderCategory[],
  nowS: number,
  league: (s: MarketSpec) => boolean,
  minLeadS = 1800,
): { spec: MarketSpec; ref: number | null }[] {
  const out: { spec: MarketSpec; ref: number | null; vol: number }[] = [];
  for (const c of cats) {
    let specs: MarketSpec[] = [];
    try {
      specs = normalizeCategory(c).specs;
    } catch {
      continue;
    }
    for (const spec of specs) {
      const cut = secs(spec.timing.tradingCutoff),
        ref = reference(c, spec.providerMarketId);
      const open = c.markets.find((m) => String(m.id) === spec.providerMarketId);
      if (
        spec.outcomes.length !== 2 ||
        !open ||
        open.resolvedAt ||
        (open.tradingStatus && open.tradingStatus !== 'OPEN')
      )
        continue;
      if (
        g === 'sports'
          ? spec.category === 'SPORTS' &&
            spec.marketType === 'SPORTS_MONEYLINE' &&
            league(spec) &&
            ref !== null &&
            cut > nowS + minLeadS &&
            cut < nowS + 10 * DAY
          : spec.category === 'POLITICS' &&
            cut > nowS + 3 * DAY &&
            cut < nowS + 120 * DAY &&
            ref !== null &&
            ref >= 0.12 &&
            ref <= 0.88 &&
            !SENSITIVE.test(`${c.title} ${spec.question} ${spec.rulesText}`)
      )
        out.push({ spec, ref, vol: Number((open as { volume24h?: unknown }).volume24h) || 0 });
    }
  }
  const cut = (x: { spec: MarketSpec }) => secs(x.spec.timing.tradingCutoff);
  return out.sort(
    (a, b) =>
      (g === 'sports'
        ? cut(a) - cut(b)
        : /* the most traded first, where the source says so */ b.vol - a.vol ||
          Math.abs(a.ref! - 0.5) - Math.abs(b.ref! - 0.5)) ||
      Number(a.spec.providerMarketId) - Number(b.spec.providerMarketId),
  );
}
const all2 = (s: MarketSpec): MarketSpec[] => {
  const t = twinOf(s);
  return t ? [s, t.spec] : [s];
};
const shares =
  (key: (s: MarketSpec) => string) =>
  (a: MarketSpec, b: MarketSpec): boolean =>
    all2(a).some((x) => all2(b).some((y) => key(x) === key(y)));
/** the same game or question, on any of the two sites */
const sharesEvent = shares((s) => `${s.provider}:${s.providerCategoryId}`),
  sharesMarket = shares((s) => `${s.provider}:${s.providerMarketId}`);
export class EventDesk {
  readonly runner: ListedRunner;
  private readonly seen = new Map<string, { at: number; c: ProviderCategory }>();
  private readonly moves = new Map<string, { p: number; jumpAt: number }>();
  private readonly cleared = new Set<string>();
  private readonly reading = new Set<string>();
  readonly game = { reads: 0, moves: 0, jumps: 0, maxGapMs: 0 };
  private readonly mine = new Map<string, EventMarket>();
  private timers: NodeJS.Timeout[] = [];
  private busy = false;
  private readonly now: () => number;
  lastChoice: Partial<Record<Group, string>> = {};
  constructor(private readonly c: EventsCfg) {
    this.now = c.now ?? c.app.now;
    const { app, store, chain } = c;
    this.runner = new ListedRunner(
      {
        now: () => Math.floor(this.now() / 1000),
        category: (s) => this.read(s, this.trendOn ? 30 : 0),
        readMarkets: (i) => chain.readRounds(i),
        resolve: (v) => chain.resolve(v),
        payOut: (i, u) => chain.payOut(i, u),
        holders: (i) => store.holders(i),
        loadDecision: (i) => store.loadDecision(i),
        saveDecision: (i, d) => store.saveDecision(i, d),
        closeEarly: (i) => app.svc.closeEarly(i),
        /* every matched trade is on the chain AND written down: the payout list comes from our records */
        drained: async (i) => {
          if (app.disp.marketBacklog(i) > 0) return false;
          await app.flush();
          return app.disp.marketBacklog(i) === 0;
        },
        alarm: (k, m, t) => app.alarm(`${k} ${m.spec.providerCategorySlug} ${t}`),
        event: () => void app.finish(),
      },
      { pollBeforeS: 60, ...(c.trend ? { readsPerTick: 8 } : {}) },
    );
  }
  private get trendOn(): boolean {
    return !!this.c.trend && !this.c.trend.look;
  }
  private async read(slug: string, maxAgeS = 0): Promise<ProviderCategory> {
    const at = this.now(),
      old = this.seen.get(slug);
    if (old && at - old.at < maxAgeS * 1000) return old.c;
    const x = await this.c.provider.category(slug);
    if ((this.seen.get(slug)?.at ?? -1) <= at) this.seen.set(slug, { at, c: x });
    /* the age counts from the question, not from the answer */
    return x;
  }
  /** price of the first side at the provider, or null when it is older than `maxAgeS`, missing or too vague */
  ref(e: EventMarket, maxAgeS = 90): number | null {
    const of = (s: MarketSpec) => {
        const x = this.seen.get(s.providerCategorySlug);
        return x && this.now() - x.at <= maxAgeS * 1000 ? reference(x.c, s.providerMarketId) : null;
      },
      a = of(e.spec),
      t = twinOf(e.spec),
      b0 = t ? of(t.spec) : null,
      b = b0 === null ? null : t!.flip ? 1 - b0 : b0;
    return a !== null && b !== null && Math.abs(a - b) > APART ? null : (a ?? b);
  }
  /** last known score of a game; null when there is none */
  score(e: EventMarket): GameScore | null {
    const a = gameScore(this.seen.get(e.spec.providerCategorySlug)?.c, e.spec),
      t = twinOf(e.spec);
    if (!t || a?.score) return a;
    const b = gameScore(this.seen.get(t.spec.providerCategorySlug)?.c, t.spec);
    return b?.score && t.flip ? { ...b, score: [b.score[1], b.score[0]] } : (b ?? a);
  }
  /** games of the last day whose score may still change (or is not known since a restart) */
  private started(): EventMarket[] {
    const t = this.now() / 1000;
    return [...this.mine.values()].filter(
      (e) => e.group === 'sports' && t >= e.gameStartS! && t < e.gameStartS! + DAY && !this.score(e)?.finished,
    );
  }
  /** the markets of a group in which new trades are possible, the oldest first */
  openAll(g: Group): EventMarket[] {
    return [...this.mine.values()]
      .filter((e) => e.group === g && !this.c.app.inPlay(e) && this.c.app.eventOpen(e))
      .sort((a, b) => a.listedS - b.listedS || (a.id < b.id ? -1 : 1));
  }
  /** the market of a group in which new trades are possible */
  open(g: Group): EventMarket | null {
    let best: EventMarket | null = null;
    for (const e of this.mine.values())
      if (e.group === g && !this.c.app.inPlay(e) && this.c.app.eventOpen(e) && (!best || e.listedS > best.listedS))
        best = e;
    return best;
  }
  private readonly places: Record<Group, (string | null)[]> = { sports: [], politics: [] };
  /** The market for the i-th bot of a group. A market keeps its bot as long as it is open, so that its offers stay in place when others come and go. */
  slot(g: Group, i: number): EventMarket | null {
    const p = this.places[g],
      e = p[i] ? this.mine.get(p[i]!) : undefined;
    if (e && !this.c.app.inPlay(e) && this.c.app.eventOpen(e)) return e;
    const free = this.openAll(g).find((x) => !p.some((id, k) => k !== i && id === x.id)) ?? null;
    p[i] = free?.id ?? null;
    return free;
  }
  /** games being played in which trades are possible, the oldest first */
  inPlay(): EventMarket[] {
    return [...this.mine.values()]
      .filter((e) => this.c.app.inPlay(e) && this.c.app.eventOpen(e))
      .sort((a, b) => a.gameStartS! - b.gameStartS! || (a.id < b.id ? -1 : 1));
  }
  /** Price to follow during a game; null = offer nothing: the price is older than 5 s, one-sided or vague, just jumped, or the game is over. */
  gameRef(e: EventMarket): number | null {
    const s = this.seen.get(e.spec.providerCategorySlug);
    if (!s || this.now() - s.at > 5000 || this.score(e)?.finished) return null;
    const m = this.moves.get(e.id);
    return m && this.now() - m.jumpAt < 4000 ? null : reference(s.c, e.spec.providerMarketId, 0.06);
  }
  /** Measures the source during a game: how often the price of its record moves, and whether its order book (read at the same moment, with the source's own time stamp) says the same. Changes nothing. */
  readonly watched = {
    reads: 0,
    failed: 0,
    moves: 0,
    jumps: 0,
    answerMs: [] as number[],
    bookAgeMs: [] as number[],
    apart: [] as number[],
  };
  private lastSeen = new Map<string, number>();
  async watch(): Promise<void> {
    if (!this.c.watch) return;
    const e = this.started().find((x) => this.score(x)?.live && !this.inPlay().includes(x));
    if (!e) return;
    const slug = e.spec.providerCategorySlug;
    if (this.reading.has(slug)) return;
    this.reading.add(slug);
    const w = this.watched,
      t = this.now(),
      keep = (a: number[], v: number) => {
        a.push(v);
        if (a.length > 5000) a.shift();
      };
    try {
      const [c, b] = await Promise.all([this.read(slug), this.c.provider.book?.(e.spec.providerMarketId)]);
      const p = reference(c, e.spec.providerMarketId),
        l = this.lastSeen.get(e.id);
      w.reads++;
      keep(w.answerMs, this.now() - t);
      if (p !== null) {
        if (l !== undefined && p !== l) w.moves++;
        if (l !== undefined && Math.abs(p - l) >= 0.05) w.jumps++;
        this.lastSeen.set(e.id, p);
      }
      if (b) {
        if (b.atMs) keep(w.bookAgeMs, this.now() - b.atMs);
        if (p !== null && b.mid !== null) keep(w.apart, Math.abs(p - b.mid));
      }
    } catch {
      w.failed++;
    } finally {
      this.reading.delete(slug);
    }
  }
  watchText(): string {
    const w = this.watched,
      q = (a: number[]) => {
        const s = [...a].sort((x, y) => x - y);
        return s.length
          ? [0.5, 0.9, 0.99]
              .map((f) => Math.round(s[Math.min(s.length - 1, Math.floor(s.length * f))]! * 1000) / 1000)
              .join('/')
          : '-';
      };
    return `reads=${w.reads} failed=${w.failed} moves=${w.moves} jumps=${w.jumps} answerMs=${q(w.answerMs)} bookAgeMs=${q(w.bookAgeMs)} apart=${q(w.apart)} (half/90%/99%)`;
  }
  /** every 2 s: fresh price and score of the games being played; removes waiting orders at the start and closes the market when the game is over */
  async play(): Promise<void> {
    await Promise.all(
      this.inPlay().map(async (e) => {
        if (!this.cleared.has(e.id)) {
          this.cleared.add(e.id);
          const n = this.c.app.svc.clearBook(e.id, 'GAME_STARTED');
          log('info', `events: ${e.title} starts, ${n} waiting order(s) removed`);
          this.c.app.announce();
        }
        const slug = e.spec.providerCategorySlug;
        if (this.reading.has(slug)) return;
        this.reading.add(slug);
        try {
          const before = this.seen.get(slug)?.at;
          const c = await this.read(slug);
          this.game.reads++;
          if (before) this.game.maxGapMs = Math.max(this.game.maxGapMs, this.now() - before);
          const p = reference(c, e.spec.providerMarketId, 0.06),
            m = this.moves.get(e.id);
          if (p !== null) {
            const jump = !!m && Math.abs(p - m.p) >= 0.05;
            if (m && p !== m.p) this.game.moves++;
            if (jump) this.game.jumps++;
            this.moves.set(e.id, { p, jumpAt: jump ? this.now() : (m?.jumpAt ?? 0) });
          }
          if (this.score(e)?.finished) {
            this.c.app.svc.closeEarly(e.id);
            this.c.app.announce();
          }
        } catch {
          /* no fresh price: nothing is offered */
        } finally {
          this.reading.delete(slug);
        }
      }),
    );
  }
  private take(x: StoredEvent): EventMarket {
    const e = describe(x);
    this.mine.set(e.id, e);
    this.c.app.addEvent(e);
    this.runner.add({
      id: e.id,
      spec: e.spec,
      metadataHash: metadataHash(e.spec),
      cutoffS: e.cutoffS,
      resolveNotBeforeS: e.rules.resolveNotBefore,
      voidAfterS: e.voidAfterS,
      ...(e.inGame ? { inGameFromS: e.gameStartS! } : {}),
    });
    return e;
  }
  /** before the app starts, so that the journals and unsettled trades of these markets are taken over */
  async load(): Promise<void> {
    for (const x of await this.c.store.loadEvents(Math.floor(this.now() / 1000))) this.take(x);
  }
  start(): void {
    const every = (ms: number, f: () => Promise<unknown>) => {
      const g = () => void f().catch((e) => log('warn', `events: ${redact(e).slice(0, 200)}`));
      g();
      this.timers.push(setInterval(g, ms));
    };
    if (!this.trendOn) every(60_000, () => this.list());
    if (this.c.trend) every((this.c.trend.everyS ?? 300) * 1000, () => this.trend());
    every((this.c.pollS ?? (this.trendOn ? 45 : 20)) * 1000, () => this.poll());
    every(2000, () => this.play());
    if (this.c.watch) every(2000, () => this.watch());
    this.runner.start(5000);
  }
  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.runner.stop();
  }
  async poll(): Promise<void> {
    const slugs = new Set<string>();
    for (const g of this.c.groups) for (const e of this.openAll(g)) for (const s of slugsOf(e.spec)) slugs.add(s);
    for (const e of this.started()) {
      const at = this.seen.get(e.spec.providerCategorySlug)?.at ?? 0,
        late = this.now() / 1000 > e.gameStartS! + 6 * 3600;
      if (this.now() - at >= (late ? 600_000 : 15_000)) for (const s of slugsOf(e.spec)) slugs.add(s);
    }
    await Promise.all([...slugs].map((s) => this.read(s).catch(() => undefined)));
    /* a game that begins before its time */
    for (const e of this.mine.values())
      if (e.inGame && !this.c.app.inPlay(e) && this.score(e)?.live) e.gameStartS = Math.floor(this.now() / 1000);
  }
  /** Every game being played needs its own fast price: a game that would be one too many is listed the old way (trading ends at its start). A game is assumed to last three hours. */
  private room(startS: number): boolean {
    const n = this.c.inGame?.max ?? 0;
    return (
      n > 0 &&
      [...this.mine.values()].filter(
        (e) => e.inGame && !this.c.app.isDone(e.id) && Math.abs(e.gameStartS! - startS) < 3 * 3600,
      ).length < n
    );
  }
  /** lists the next market of every group that has none */
  async list(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const g of this.c.groups)
        for (let room = (this.c.max?.[g] ?? 1) - this.openAll(g).length; room > 0; room--) {
          const nowS = Math.floor(this.now() / 1000),
            cats = await this.c.provider.open(g),
            all = candidates(
              g,
              cats,
              nowS,
              this.c.league ?? ((s) => s.details['league'] === 'NBA'),
              this.c.inGame?.minLeadS,
            );
          const pin = this.c.pin?.[g];
          let pick = all.find((x) => !this.used(x.spec) && (!pin || x.spec.providerMarketId === pin)) ?? null;
          if (!pick && pin)
            for (const c of cats) {
              const spec = normalizeCategory(c).specs.find((s) => s.providerMarketId === pin);
              if (spec && secs(spec.timing.tradingCutoff) > nowS + 600 && !this.used(spec)) pick = { spec, ref: null };
            }
          pick ??= all.find((x) => !this.used(x.spec)) ?? null;
          if (!pick) {
            if (this.lastChoice[g] !== 'nothing suitable')
              log('info', `events: nothing suitable for ${g} (${cats.length} records)`);
            this.lastChoice[g] = 'nothing suitable';
            break;
          }
          const spec =
            (g === 'sports' &&
              this.room(secs(pick.spec.timing.tradingCutoff)) &&
              withInGame(pick.spec, this.c.inGame!.tradeS, this.c.inGame!.resultAfterS)) ||
            pick.spec;
          const { id, rules } = rulesFromSpec(spec, nowS);
          const x: StoredEvent = {
            id,
            key: `${g}-${pick.spec.provider === 'polymarket' ? 'p' : ''}${pick.spec.providerMarketId}`,
            grp: g,
            spec,
            rules,
            listedS: nowS,
          };
          await this.c.store.addEvent(x);
          this.take(x);
          this.lastChoice[g] = pick.spec.question;
          log(
            'info',
            `events: listed ${g}: ${pick.spec.question} (${pick.spec.providerCategorySlug}), other choices: ${all
              .slice(0, 6)
              .map((q) => `${q.spec.providerMarketId}=${q.spec.question.slice(0, 60)}`)
              .join(' | ')}`,
          );
        }
    } finally {
      this.busy = false;
    }
    await this.poll();
  }
  readonly trending = { at: 0, listed: 0, off: 0, twins: 0 };
  /** The list of both sites: new ones are added, untraded ones that are no longer trending are taken off. A market with trades (or with somebody's waiting order) always stays until it is decided and paid. */
  async trend(): Promise<void> {
    const T = this.c.trend,
      P = this.c.provider;
    if (!T || !P.trending || this.busy) return;
    this.busy = true;
    try {
      for (const g of this.c.groups) {
        const t0 = this.now(),
          both = await P.trending(g),
          nowS = Math.floor(this.now() / 1000),
          all = rank(g, both, nowS, this.c.inGame?.minLeadS),
          max = T.max[g],
          want = all.slice(0, max);
        log(
          'info',
          `trending ${g}: ${both.predict?.length ?? 'no answer'} + ${both.poly?.cats.length ?? 'no answer'} records in ${this.now() - t0} ms, ${all.length} events, ${all.filter((x) => x.sites === 2).length} on both, ${all.filter((x) => twinOf(x.spec)).length} matched${T.look ? `; would list: ${want.map((x) => `${Math.round(x.vol)} ${twinOf(x.spec) ? 'both' : x.spec.provider === 'polymarket' ? 'B' : 'A'}${x.sites === 2 && !twinOf(x.spec) ? '*' : ''} ${x.spec.question.slice(0, 70)}`).join(' | ')}` : ''}`,
        );
        if (T.look) continue;
        const has = (t: Topic, e: EventMarket) =>
            t.key === e.set.key || t.parts.some((x) => sharesEvent(e.spec, x.spec)),
          place = (e: EventMarket): number => {
            const i = all.findIndex((t) => has(t, e));
            return i < 0 ? Infinity : i;
          },
          sure = !!both.predict && !!both.poly,
          app = this.c.app;
        const idle = (e: EventMarket) =>
            !app.traded(e.id) && ![...app.svc.restingMakers(e.id)].some((a) => !T.own?.has(a)),
          rested = (e: EventMarket) => nowS - e.listedS >= (T.minStayS ?? 1800);
        /* markets of one question or game come and go together */
        const sets = (): {
          l: EventMarket[];
          i: number;
          idle: boolean;
        }[] => {
          const m = new Map<string, EventMarket[]>();
          for (const e of this.openAll(g)) m.set(e.set.key, [...(m.get(e.set.key) ?? []), e]);
          return [...m.values()]
            .map((l) => ({ l, i: Math.min(...l.map(place)), idle: l.every(idle) }))
            .sort((a, b) => b.i - a.i);
        };
        const off = async (l: EventMarket[]) => {
          for (const e of l) if (!(await this.takeOff(e))) return false;
          return true;
        };
        if (sure)
          for (const x of sets()) {
            if (x.idle && x.i >= 2 * max && x.l.every(rested))
              await off(x.l); /* a date or name that is as good as decided makes room for another one */
            else if (g === 'politics' && x.l.length > 1)
              for (const e of x.l) {
                const p = this.ref(e);
                if (p !== null && (p < 0.03 || p > 0.97) && idle(e) && rested(e)) await this.takeOff(e);
              }
          }
        for (const t of want) {
          const old = this.openAll(g).filter((e) => has(t, e)),
            fresh = t.parts.filter((x) => ![...this.mine.values()].some((e) => sharesMarket(e.spec, x.spec)));
          const add =
            g === 'sports'
              ? fresh.filter((x) => !old.some((e) => isSpread(e.spec) === isSpread(x.spec)))
              : fresh.slice(0, Math.max(0, (T.parts ?? 5) - old.length));
          if (!add.length || (!old.length && g === 'sports' && isSpread(add[0]!.spec))) continue;
          if (!old.length) {
            const now = sets();
            if (
              now.length >= 2 * max ||
              now.filter((x) => x.idle || !x.l.some((e) => app.traded(e.id))).length >= max
            ) {
              const out = sure ? now.find((x) => x.idle && x.i >= max && x.l.every(rested)) : undefined;
              if (!out || !(await off(out.l))) break;
            }
          }
          for (const x of add) {
            if (this.openAll(g).length >= (T.cap?.[g] ?? Infinity)) break;
            try {
              await this.add(g, await this.twin(g, x, nowS), nowS, {
                key: old[0]?.set.key ?? t.key,
                title: old[0]?.set.title ?? t.title,
                part: partName(x.spec),
              });
            } catch (e) {
              log('warn', `events: ${x.spec.providerCategorySlug} not listed: ${redact(e).slice(0, 160)}`);
            }
          }
        }
        for (const e of this.mine.values())
          if (e.group === g) {
            const i = place(e);
            if (i < Infinity) {
              const j = all[i]!.parts.findIndex((x) => sharesMarket(x.spec, e.spec));
              /* place of the question, then of the market within it */
              e.hot = i + (j < 0 ? (isSpread(e.spec) ? 1 : 98) : Math.min(j, 98)) / 100;
            } else delete e.hot;
          }
        this.trending.at = this.now();
      }
    } finally {
      this.busy = false;
    }
    if (!T.look) await this.poll();
  }
  /** the other site has this market but not in its list: ask for it, so that its result is checked too */
  private async twin(g: Group, p: Pick, nowS: number): Promise<MarketSpec> {
    if (!p.link || twinOf(p.spec) || !this.c.provider.byCondition) return p.spec;
    const c = await this.c.provider.byCondition(`0x${p.link}`).catch(() => null),
      q = c && usable(g, c, nowS)[0];
    return (q && merge({ spec: p.spec, ref: p.ref }, q)?.spec) || p.spec;
  }
  private async add(g: Group, spec0: MarketSpec, nowS: number, set: EventMarket['set']): Promise<void> {
    /* a market that comes back after it was taken off is a new one: its old order book is closed for good */
    const s1: MarketSpec = { ...spec0, details: { ...spec0.details, set, listedAt: nowS } },
      spec =
        (g === 'sports' &&
          s1.provider === 'predict.fun' &&
          s1.details['league'] === 'NBA' &&
          !isSpread(s1) &&
          this.room(secs(s1.timing.tradingCutoff)) &&
          withInGame(s1, this.c.inGame!.tradeS, this.c.inGame!.resultAfterS)) ||
        s1;
    const { id, rules } = rulesFromSpec(spec, nowS);
    const x: StoredEvent = {
      id,
      key: `${g}-${spec.provider === 'polymarket' ? 'p' : ''}${spec.providerMarketId}`,
      grp: g,
      spec,
      rules,
      listedS: nowS,
    };
    await this.c.store.addEvent(x);
    this.take(x);
    this.trending.listed++;
    if (twinOf(spec)) this.trending.twins++;
    log('info', `events: listed ${g}: ${spec.question} (${slugsOf(spec).join(' + ')})`);
  }
  /** false = somebody has just traded it */
  private async takeOff(e: EventMarket): Promise<boolean> {
    if (!this.c.store.removeEvent || !this.c.app.dropEvent(e.id)) return false;
    this.mine.delete(e.id);
    this.runner.drop(e.id);
    await this.c.app.flush();
    await this.c.store.removeEvent(e.id);
    this.trending.off++;
    log('info', `events: taken off (not trending, not traded): ${e.title}`);
    return true;
  }
  /** listed before, or (politics) another question about the same event is open: the page shows different subjects */
  private used(s: MarketSpec): boolean {
    return [...this.mine.values()].some(
      (e) =>
        e.spec.provider === s.provider &&
        (e.spec.providerMarketId === s.providerMarketId ||
          (s.provider === 'polymarket' &&
            e.spec.providerCategoryId === s.providerCategoryId &&
            this.c.app.eventOpen(e))),
    );
  }
}
