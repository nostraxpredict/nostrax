// The round markets of the beta: each is one series of back-to-back 5-minute rounds on the same contract, decided by the contract from the prices of the Reflector oracle.
import { createHash } from 'node:crypto'; import { slotOf } from '../oracle/series.js'; import type { Coin, Pair } from '../oracle/coins.js'; import type { ListedRules } from '../market/listed.js'; import type { MarketSpec } from '../market/model.js';
/** what the page needs of every market */ export interface Shown { key: string; title: string; question: string; /** what the two sides are called */ names: readonly [string, string]; rule: string }
/** sports or politics: one market with its own rules (src/beta/events.ts) */ export interface EventMarket extends Shown { kind: 'event'; group: 'sports' | 'politics'; id: string; spec: MarketSpec; rules: ListedRules; listedS: number; cutoffS: number; voidAfterS: number; /** sports: when the game starts */ gameStartS?: number; /** trading goes on during the game */ inGame?: boolean }
export type AnyMarket = Market | EventMarket; export const isEvent = (m: AnyMarket): m is EventMarket => 'kind' in m;
export interface Market extends Shown { series: number; firstStartS: number; /** [YES wins, NO wins] */ pair: Pair; /** the contract our contract asks for prices */ oracle: string }
const COINS: readonly Coin[] = ['BTC', 'ETH', 'SOL', 'USD']; const FULL: Record<Coin, string> = { BTC: 'Bitcoin', ETH: 'Ethereum', SOL: 'Solana', USD: 'US dollar' };
const DECIDED = 'The contract on Stellar decides each round itself from the prices of the Reflector oracle: the average price of the five minutes before the start and before the end, over ten exchanges. We have no key that could change a result.';
export const updown = (p: Pair): boolean => p[1] === 'USD';
/** Texts follow from the pair, so a market can not be described as something it is not. */
export function market(x: { key: string; series: number; firstStartS: number; pair: Pair; oracle: string }): Market {
  const [y, n] = x.pair; if (!/^[a-z0-9-]{2,20}$/.test(x.key) || !Number.isInteger(x.series) || x.series < 1 || x.firstStartS % 300 !== 0 || !COINS.includes(y) || !COINS.includes(n) || y === n || y === 'USD') throw new Error(`market ${x.key} is not usable`);
  return updown(x.pair) ? { ...x, title: `${y} Up or Down`, question: `Will ${FULL[y]} be higher at the end of the round?`, names: ['Up', 'Down'], rule: `"Up" wins if the price at the end is higher than at the start, "Down" if it is lower. Exactly the same price pays 50/50. ${DECIDED} If the oracle has no price for one hour, anybody can close the round 50/50.` }
    : { ...x, title: `${y} vs ${n}`, question: `Will ${y} outperform ${FULL[n]}?`, names: [y, n], rule: `The coin with the higher percentage return wins, also when both fall. An exact tie pays 50/50. ${DECIDED} If the oracle has no price for one hour, anybody can close the round 50/50.` };
}
export class Markets {
  private readonly bySeries = new Map<number, Market>(); private readonly byKey = new Map<string, Market>();
  constructor(readonly list: readonly Market[]) { if (!list.length) throw new Error('no market'); for (const m of list) { if (this.bySeries.has(m.series) || this.byKey.has(m.key)) throw new Error(`market ${m.key} exists twice`); this.bySeries.set(m.series, m); this.byKey.set(m.key, m); } }
  /** the market a round belongs to: its number is part of the round id */ of(roundId: string): Market | undefined { const s = slotOf(roundId); return s ? this.bySeries.get(s.series) : undefined; }
  get(key: string): Market | undefined { return this.byKey.get(key); }
}
/** Every market has its own market maker account with its own trading key; the first market keeps the original one. */
export const botSeed = (seed: string, key: string): string => (key === 'btc-sol' ? seed : createHash('sha256').update(`Nostrax market maker v1|${key}|${seed}`).digest('hex'));
export const botKeyName = (key: string): string => (key === 'btc-sol' ? 'bot' : `bot-${key}`);
