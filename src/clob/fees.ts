// Trading-fee arithmetic. Byte-for-byte the contract's fee_amount(): integer only, rounded UP per fill, exponent 1.
// APPROVED MODEL (owner product decision D-074, Phase 4.4.1, contract v6.4 and later): model 'min'
//   fee = ceil( qty * min(p, S - p) * rate_bps / (S * 10_000) ),   p = outcome price in micro-collateral, S = PAYOUT_SCALE
//   (= 0.02 * min(p, 1-p) per share at 200 bps; maker 0 bps; the public Testnet beta may run 0/0).
// LEGACY model 'pq' (contracts v6..v6.3 and every Phase 3.2-4.4 benchmark): fee = ceil( qty * p * (S - p) * rate / (S * S * 10_000) ). Selected explicitly per engine/market.
export const S = 1_000_000n;
export const MAX_FEE_BPS = 1_000;
export const APPROVED_FEES = { takerBps: 200, makerBps: 0 } as const;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
export type FeeModel = 'min' | 'pq';
export const DEFAULT_FEE_MODEL: FeeModel = 'min';
export function feeAmount(rateBps: number, price: bigint, qty: bigint, model: FeeModel = DEFAULT_FEE_MODEL): bigint {
  if (rateBps === 0) return 0n;
  if (model === 'pq') return ceilDiv(qty * price * (S - price) * BigInt(rateBps), S * S * 10_000n);
  const m = price < S - price ? price : S - price;
  return ceilDiv(qty * m * BigInt(rateBps), S * 10_000n);
}
/** Upper bound of the fee for `qty` shares at ANY price: min(p,1-p) <= 1/2 ('min': qty*rate/20000) resp. p(1-p) <= 1/4 ('pq': qty*rate/40000); what an order's signed max_fee must cover to be accepted at all. */
export function maxPossibleFee(rateBps: number, qty: bigint, model: FeeModel = DEFAULT_FEE_MODEL): bigint {
  return rateBps === 0 ? 0n : ceilDiv(qty * BigInt(rateBps), model === 'pq' ? 40_000n : 20_000n);
}
/** Order value in base collateral units (floor): qty * price / S. Used by the minimum-order-value rule. */
export function orderValue(price: bigint, qty: bigint): bigint {
  return (qty * price) / S;
}
export const MIN_ORDER_VALUE_USDC = 10_000_000n; // approved: 1 USDC = 10^7 base units (Stellar USDC / TUSDC have 7 decimals); 0 disables it (zero-fee Testnet)
