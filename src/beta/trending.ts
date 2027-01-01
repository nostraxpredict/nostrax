// What is trending on both sites (owner, D-098): one list per group, ranked by the money traded there in the last 24 hours (both sites added up). A market that both have is listed once and needs the same result from both; a market that only one has is listed too. Prices are never shown, they only guide our market maker.
import type { ProviderCategory } from '../provider/schemas.js';
import { normalizeCategory } from '../adapters/index.js';
import { datesIn } from '../adapters/politics.js';
import { conditionKey, type PolyTrend } from '../provider/polymarket.js';
import type { MarketSpec } from '../market/model.js';
import { reference, type Group } from './events.js';
/** null = the site did not answer (nothing is taken off then); an empty list = it is not in use */
export interface Both {
  predict: ProviderCategory[] | null;
  poly: PolyTrend | null;
}
interface Row {
  spec: MarketSpec;
  ref: number;
  /** 24 h volume of this one market, where known */
  own: number;
  /** id of the same market on the other site */
  link: string | null;
  /** what the group of markets and this one of them are called */
  title: string;
}
export interface Pick {
  spec: MarketSpec;
  ref: number;
  /** another site has this market too, but it was not in its list: worth asking for */
  link: string | null;
}
/** One question or one game. Its own fields are those of the first market. `parts`: politics = all its markets (dates, names), the most traded first; sports = who wins, then the spread closest to 50/50. */
export interface Topic extends Pick {
  key: string;
  title: string;
  vol: number;
  /** sites that have the event */
  sites: 1 | 2;
  parts: Pick[];
}
export const isSpread = (s: MarketSpec): boolean => s.marketType === 'SPORTS_SPREADS';
export const spreadText = (line: number): string => `${line > 0 ? '+' : ''}${line}`;
/** what one market of a group is called */
export const partName = (s: MarketSpec): string =>
  s.category !== 'SPORTS'
    ? String(s.details['option'] ?? s.question)
    : isSpread(s)
      ? 'Spread'
      : s.outcomes[0]!.label === 'Yes'
        ? s.question
        : 'Winner';
const DAY = 86_400,
  secs = (iso: string) => Math.floor(Date.parse(iso) / 1000),
  SOURCE = /polymarket|kalshi|predict\.fun/i;
const plain = (s: string): string =>
  s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
/** "Giants" and "New York Giants" are the same team; "United" alone would be, too, so both names of a game are always compared */
const sameName = (a: string, b: string): boolean => {
  const x = plain(a),
    y = plain(b);
  return !!x && !!y && (x === y || x.endsWith(` ${y}`) || y.endsWith(` ${x}`));
};
/** the two contestants in the order of the answers; null for Yes/No */
function sides(s: MarketSpec): [string, string] | null {
  if (s.outcomes[0]!.label === 'Yes') return null;
  const teams = (s.details['teams'] ?? []) as { name: string; abbreviation: string }[];
  const n = s.outcomes.map(
    (o) => teams.find((t) => t.abbreviation === (o.ref as { team?: string } | undefined)?.team)?.name ?? o.label,
  );
  return [n[0]!, n[1]!];
}
const words = (s: string): Set<string> => new Set(plain(s).split(' '));
/** share of common words of two texts */
const alike = (a: string, b: string): number => {
  const x = words(a),
    y = words(b);
  let n = 0;
  for (const w of x) if (y.has(w)) n++;
  return n / (x.size + y.size - n || 1);
};
/** Is it really the same market? Same question (or the same two teams), same dates, same rules for a game without a result, nearly the same text. Anything unclear = no. */
export function sameMarket(a: MarketSpec, b: MarketSpec): { flip: boolean } | null {
  if (a.category !== b.category || a.marketType !== b.marketType) return null;
  const gap = Math.abs(secs(a.timing.tradingCutoff) - secs(b.timing.tradingCutoff));
  if (gap > (a.category === 'SPORTS' ? 900 : 36 * 3600)) return null;
  for (const re of [
    /last fair market price/i,
    /50-50/,
    /by that time, this market will resolve to "Yes"/,
    /by that time, this market will resolve to "No"/,
  ])
    if (re.test(a.rulesText) !== re.test(b.rulesText)) return null;
  const d = (s: MarketSpec) => [...new Set(datesIn(s.rulesText))].sort().join();
  if (d(a) !== d(b) || alike(a.rulesText, b.rulesText) < 0.8) return null;
  const x = sides(a),
    y = sides(b);
  if (!x !== !y) return null;
  if (!x || !y) return plain(a.question) === plain(b.question) ? { flip: false } : null;
  const straight = sameName(x[0], y[0]) && sameName(x[1], y[1]),
    swapped = sameName(x[0], y[1]) && sameName(x[1], y[0]);
  if (straight === swapped) return null;
  /* the same number of points for the same team */
  if (isSpread(a)) {
    const l = Number(a.details['line']),
      m = Number(b.details['line']) * (swapped ? -1 : 1);
    if (!Number.isFinite(l) || l !== m) return null;
  }
  return { flip: swapped };
}
/** One market from two sites. Sports: the site with the score board leads; politics: the site with the payout on the Polygon chain. */
export function merge(
  p: { spec: MarketSpec; ref: number | null },
  q: { spec: MarketSpec; ref: number | null },
): { spec: MarketSpec; ref: number } | null {
  const s = sameMarket(p.spec, q.spec);
  if (!s) return null;
  const [a, b] = p.spec.category === 'SPORTS' ? [p, q] : [q, p];
  const turned = b.ref === null ? null : s.flip ? 1 - b.ref : b.ref;
  if (a.ref !== null && turned !== null && Math.abs(a.ref - turned) > 0.15)
    return null; /* such different prices are rarely the same question */
  const ref = a.ref ?? turned;
  return ref === null
    ? null
    : { spec: { ...a.spec, details: { ...a.spec.details, twin: { spec: b.spec, flip: s.flip } } }, ref };
}
/** "ends in a draw" says little without the teams: never offered */
const isDraw = (s: MarketSpec): boolean =>
  (s.details['soccer'] as { event?: string } | undefined)?.event === 'DRAW' || / end in a draw\?$/i.test(s.question);
/** the markets of one record that may be offered now */
export function usable(g: Group, c: ProviderCategory, nowS: number, minLeadS = 1800): Row[] {
  let specs: MarketSpec[];
  try {
    specs = normalizeCategory(c).specs;
  } catch {
    return [];
  }
  const out: Row[] = [];
  for (const spec of specs) {
    const m = c.markets.find((x) => String(x.id) === spec.providerMarketId) as
        (ProviderCategory['markets'][number] & { volume24h?: unknown; polymarketConditionIds?: unknown }) | undefined,
      ref = reference(c, spec.providerMarketId),
      cut = secs(spec.timing.tradingCutoff);
    if (
      !m ||
      ref === null ||
      spec.outcomes.length !== 2 ||
      m.resolvedAt ||
      (m.tradingStatus && m.tradingStatus !== 'OPEN') ||
      !/^(REGISTERED|UNPAUSED)$/.test(m.status) ||
      isDraw(spec) ||
      SOURCE.test(`${c.title} ${spec.question} ${spec.rulesText}`)
    )
      continue;
    if (
      g === 'sports'
        ? spec.category !== 'SPORTS' ||
          (spec.marketType !== 'SPORTS_MONEYLINE' && !isSpread(spec)) ||
          cut < nowS + minLeadS ||
          cut > nowS + 10 * DAY ||
          ref < 0.03 ||
          ref > 0.97
        : spec.category !== 'POLITICS' || cut < nowS + DAY || cut > nowS + 400 * DAY || ref < 0.05 || ref > 0.95
    )
      continue;
    const l =
      Array.isArray(m.polymarketConditionIds) && m.polymarketConditionIds.length === 1
        ? String(m.polymarketConditionIds[0])
        : null;
    out.push({
      spec,
      ref,
      own: Number(m.volume24h) || 0,
      link: spec.provider === 'polymarket' ? conditionKey(m.conditionId) : l && conditionKey(l),
      title: String(spec.details['gameTitle'] ?? c.title),
    });
  }
  return out;
}
/** the two contestants of a game, for finding the same game without a stored link */
const gameKey = (s: MarketSpec): string | null => {
  const t =
    sides(s) ??
    (s.details['teams'] as { name: string }[] | undefined)?.map((x) => x.name) ??
    String(s.details['gameTitle'] ?? '')
      .replace(/^[^:]*: /, '')
      .split(/ vs\.? /i);
  return s.category === 'SPORTS' && t.length === 2
    ? `${t
        .map((x) =>
          plain(x)
            .replace(/\b(fc|afc|cf|sc)\b/g, '')
            .trim(),
        )
        .sort()
        .join('|')}|${secs(s.timing.tradingCutoff)}`
    : null;
};
/** Ranked list, one entry per question or game. */
export function rank(g: Group, both: Both, nowS: number, minLeadS = 1800): Topic[] {
  interface Ev {
    p: Row[];
    q: Row[];
    pv: number;
    /** one game may have two records on a site, each with its own volume */
    qv: Map<string, number>;
  }
  const evs = new Map<string, Ev>(),
    byKey = new Map<string, string>(),
    byEvent = new Map<string, string>();
  const ev = (k: string): Ev => {
    let e = evs.get(k);
    if (!e) evs.set(k, (e = { p: [], q: [], pv: 0, qv: new Map() }));
    return e;
  };
  for (const c of both.poly?.cats ?? []) {
    const rows = usable(g, c, nowS, minLeadS);
    if (!rows.length) continue;
    const gk = gameKey(rows[0]!.spec),
      k = gk ? `g:${gk}` : `q${c.id}`,
      e = ev(k);
    byEvent.set(String(c.id), k);
    e.q.push(...rows);
    e.qv.set(
      String(c.id),
      Math.max(e.qv.get(String(c.id)) ?? 0, Number((c as { volume24h?: unknown }).volume24h) || 0),
    );
    for (const r of rows) byKey.set(gameKey(r.spec) ?? plain(r.spec.question), k);
  }
  for (const c of both.predict ?? []) {
    const rows = usable(g, c, nowS, minLeadS);
    if (!rows.length) continue;
    let k = `p${c.id}`;
    for (const m of c.markets) {
      const l = (m as { polymarketConditionIds?: unknown }).polymarketConditionIds,
        id = Array.isArray(l) && l.length ? both.poly?.eventOf.get(conditionKey(String(l[0]))) : undefined;
      if (id) {
        k = byEvent.get(id) ?? `q${id}`;
        break;
      }
    }
    if (k[0] === 'p')
      for (const r of rows) {
        const o = byKey.get(gameKey(r.spec) ?? plain(r.spec.question));
        if (o) {
          k = o;
          break;
        }
      }
    const e = ev(k);
    e.p.push(...rows);
    e.pv += Number((c as { stats?: { volume24hUsd?: unknown } | null }).stats?.volume24hUsd) || 0;
  }
  const order = (a: Row, b: Row) =>
    b.own - a.own ||
    Math.abs(a.ref - 0.5) - Math.abs(b.ref - 0.5) ||
    Number(a.spec.providerMarketId) - Number(b.spec.providerMarketId);
  const out: Topic[] = [];
  for (const [key, e] of evs) {
    const qv = [...e.qv.values()].reduce((a, b) => a + b, 0),
      sites = e.p.length && e.q.length ? 2 : 1,
      known = new Map(e.q.map((q) => [q.link, q.own])),
      first = e.p.length > 0 && (e.pv >= qv || !e.q.length);
    for (const p of e.p) p.own = known.get(p.link) ?? 0;
    /* the site where more is traded says which markets there are; each one is joined with the same one of the other site */
    const picks = (lead: Row[], rest: Row[]): Pick[] =>
      [...lead].sort(order).map((x) => {
        const o = x.link ? rest.find((y) => y.link === x.link) : undefined,
          m = o && (x.spec.provider === 'polymarket' ? merge(o, x) : merge(x, o));
        return m
          ? { ...m, link: null }
          : { spec: x.spec, ref: x.ref, link: x.spec.provider === 'polymarket' ? null : x.link };
      });
    const of = (f: (r: Row) => boolean): Pick[] => {
      const p = e.p.filter(f),
        q = e.q.filter(f);
      return first && p.length ? picks(p, q) : q.length ? picks(q, p) : picks(p, q);
    };
    let parts: Pick[];
    if (g === 'sports') {
      const win = of((r) => !isSpread(r.spec));
      if (!win.length) continue;
      const spread = of((r) => isSpread(r.spec))
        .filter((x) => Math.abs(x.ref - 0.5) <= 0.25)
        .sort((a, b) => Math.abs(a.ref - 0.5) - Math.abs(b.ref - 0.5));
      parts = [win.find((x) => x.spec.details['twin']) ?? win[0]!, ...spread.slice(0, 1)];
    } else {
      parts = of(() => true);
    }
    out.push({ ...parts[0]!, key, title: (first ? e.p : e.q)[0]!.title, vol: e.pv + qv, sites, parts });
  }
  return out.sort((a, b) => b.vol - a.vol || (a.spec.question < b.spec.question ? -1 : 1));
}
