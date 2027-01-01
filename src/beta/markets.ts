// The round markets of the beta: each is one series of back-to-back rounds (5 minutes, 1 hour or 1 day) on the same contract, decided by the contract from the prices of the Reflector oracle.
import { createHash } from 'node:crypto';
import { slotOf } from '../oracle/series.js';
import type { Coin, Pair } from '../oracle/coins.js';
import type { ListedRules } from '../market/listed.js';
import type { MarketSpec } from '../market/model.js';
/** what the page needs of every market */
export interface Shown {
  key: string;
  title: string;
  question: string;
  /** what the two sides are called */
  names: readonly [string, string];
  rule: string;
}
/** sports or politics: one market with its own rules (src/beta/events.ts) */
export interface EventMarket extends Shown {
  kind: 'event';
  group: 'sports' | 'politics';
  id: string;
  spec: MarketSpec;
  rules: ListedRules;
  listedS: number;
  cutoffS: number;
  voidAfterS: number;
  /** sports: the competition */
  league?: string;
  /** place in the list of what is trending, 0 = first */
  hot?: number;
  /** markets that are shown together: the dates or names of one question, or the winner and the spread of one game */
  set: {
    key: string;
    title: string;
    part: string;
  };
  /** a spread: points of the first side */
  line?: number;
  /** sports: when the game starts */
  gameStartS?: number;
  /** trading goes on during the game */
  inGame?: boolean;
}
export type AnyMarket = Market | EventMarket;
export const isEvent = (m: AnyMarket): m is EventMarket => 'kind' in m;
export interface Market extends Shown {
  series: number;
  firstStartS: number;
  /** seconds of one round */
  lengthS: number;
  /** storage places the rounds of the series share on the chain */
  slots: number;
  /** without a price for this long after the end, anybody can close the round 50/50 */
  voidAfterS: number;
  /** Reflector forgets a price after about 22 hours: the start price must be copied into the notebook contract (`oracle`) before that */ keep: boolean;
  /** [YES wins, NO wins] */
  pair: Pair;
  /** the contract our contract asks for prices */
  oracle: string;
}
const COINS: readonly Coin[] = ['BTC', 'ETH', 'SOL', 'USD'];
const FULL: Record<Coin, string> = { BTC: 'Bitcoin', ETH: 'Ethereum', SOL: 'Solana', USD: 'US dollar' };
export const lengthName = (s: number): string => LENGTHS[s]?.name ?? `${s} seconds`;
export const updown = (p: Pair): boolean => p[1] === 'USD';
/** the lengths we run; everything that depends on the length is decided here */
const LENGTHS: Record<number, { name: string; slots: number; voidAfterS: number; keep: boolean }> = {
  300: { name: '5 minutes', slots: 2, voidAfterS: 3600, keep: false },
  3600: { name: '1 hour', slots: 3, voidAfterS: 3600, keep: false },
  86400: { name: '1 day', slots: 3, voidAfterS: 43_200, keep: true },
};
/** Texts follow from the pair and the length, so a market can not be described as something it is not. */
export function market(x: {
  key: string;
  series: number;
  firstStartS: number;
  pair: Pair;
  oracle: string;
  lengthS?: number;
}): Market {
  const lengthS = x.lengthS ?? 300,
    L = LENGTHS[lengthS];
  if (!L) throw new Error(`market ${x.key}: no rounds of ${lengthS} seconds`);
  const { name: _n, ...rest } = L,
    DECIDED = `The contract on Stellar decides each round itself from the prices of the Reflector oracle: the average price of the five minutes before the start and before the end, over ten exchanges. We have no key that could change a result.${L.keep ? ' Reflector keeps a price for less than a day, so the start price is copied on Stellar by a small contract that can only copy; anybody can trigger the copy.' : ''}${lengthS === 86400 ? ' A round lasts from midnight to midnight UTC.' : ''}`,
    NONE = `If the oracle has no price for ${L.voidAfterS === 3600 ? 'one hour' : '12 hours'}, anybody can close the round 50/50.`;
  const [y, n] = x.pair;
  if (
    !/^[a-z0-9-]{2,20}$/.test(x.key) ||
    !Number.isInteger(x.series) ||
    x.series < 1 ||
    x.firstStartS % lengthS !== 0 ||
    !COINS.includes(y) ||
    !COINS.includes(n) ||
    y === n ||
    y === 'USD'
  )
    throw new Error(`market ${x.key} is not usable`);
  return updown(x.pair)
    ? {
        ...x,
        lengthS,
        ...rest,
        title: `${y} Up or Down`,
        question: `Will ${FULL[y]} be higher at the end of the round?`,
        names: ['Up', 'Down'],
        rule: `"Up" wins if the price at the end is higher than at the start, "Down" if it is lower. Exactly the same price pays 50/50. ${DECIDED} ${NONE}`,
      }
    : {
        ...x,
        lengthS,
        ...rest,
        title: `${y} vs ${n}`,
        question: `Will ${y} outperform ${FULL[n]}?`,
        names: [y, n],
        rule: `The coin with the higher percentage return wins, also when both fall. An exact tie pays 50/50. ${DECIDED} ${NONE}`,
      };
}
export class Markets {
  private readonly bySeries = new Map<number, Market>();
  private readonly byKey = new Map<string, Market>();
  constructor(readonly list: readonly Market[]) {
    if (!list.length) throw new Error('no market');
    for (const m of list) {
      if (this.bySeries.has(m.series) || this.byKey.has(m.key)) throw new Error(`market ${m.key} exists twice`);
      this.bySeries.set(m.series, m);
      this.byKey.set(m.key, m);
    }
  }
  /** the market a round belongs to: its number is part of the round id */
  of(roundId: string): Market | undefined {
    const s = slotOf(roundId);
    return s ? this.bySeries.get(s.series) : undefined;
  }
  get(key: string): Market | undefined {
    return this.byKey.get(key);
  }
}
/** Every market has its own market maker account with its own trading key; the first market keeps the original one. */
export const botSeed = (seed: string, key: string): string =>
  key === 'btc-sol' ? seed : createHash('sha256').update(`Nostrax market maker v1|${key}|${seed}`).digest('hex');
export const botKeyName = (key: string): string => (key === 'btc-sol' ? 'bot' : `bot-${key}`);
