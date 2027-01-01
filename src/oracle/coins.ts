// The assets our markets compare. "USD" is always worth exactly one dollar (contracts/updown_oracle), so "BTC against USD" asks: did BTC rise?
export type Feed = 'BTC' | 'ETH' | 'SOL';
export type Coin = Feed | 'USD';
export type Pair = readonly [Coin, Coin];
/** everything we need live prices for */
export const FEEDS: readonly Feed[] = ['BTC', 'ETH', 'SOL'];
export const isFeed = (c: Coin): c is Feed => c !== 'USD';
export const feedsOf = (p: readonly Coin[]): Feed[] => p.filter(isFeed);
/** one dollar as Reflector writes it (14 decimals) */
export const ONE_USD = '100000000000000';
