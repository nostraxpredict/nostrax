import { PmChain, type PmCfg, ContractError } from './pm.js';
import type { OnchainParams } from './params.js';
import { invoke, type CliCfg } from './stellarCli.js';
import type { Order, SignedOrder } from '../clob/message.js';
import type { Fill } from '../clob/engine.js';

export interface ExCfg extends PmCfg {
  matcher: string;
}
const so = (s: SignedOrder) => ({ order: ordArg(s.order), sig: s.sig });
/** CLI JSON: u32/u64 are numbers (values here are far below 2^53), i128 is a string. */
const num = (v: bigint): number => {
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('u64 too large for CLI JSON');
  return Number(v);
};
const ordArg = (o: Order) => ({
  market_id: o.marketId,
  maker: o.maker,
  outcome: o.outcome,
  side: o.side,
  price: num(o.price),
  qty: o.qty.toString(),
  expiry: num(o.expiry),
  nonce: num(o.nonce),
  max_fee: (o.maxFee ?? 0n).toString(),
  flags: o.flags ?? 0,
});

const KIND = { TRADE: 0, MINT: 1, MERGE: 2 } as const;
export const batchArg = (fills: Fill[]) =>
  fills.map((f) => ({
    fill_id: f.fillId,
    kind: KIND[f.kind],
    a: so(f.a),
    b: so(f.b),
    qty: f.qty.toString(),
    price: num(f.price),
    taker: f.taker ?? 0,
  }));

/** pm_exchange v4/v5: PmChain plus signed-order settlement. Writes are signed by the named identity (the matcher for settle_*). */
export class ExchangeChain extends PmChain {
  /** v6: markets carry immutable fee parameters (basis points of the p*(1-p) curve). */
  override createMarket(p: OnchainParams, fees: { takerBps: number; makerBps: number } = { takerBps: 0, makerBps: 0 }) {
    return invoke(this.cli(this.ex.admin), 'create_market', {
      id: p.id,
      metadata_hash: p.metadataHash,
      market_type: p.marketType,
      cutoff: p.tradingCutoff,
      resolve_not_before: p.resolveNotBefore,
      void_after: p.voidAfter,
      void_payout: p.voidPayout,
      taker_fee_bps: fees.takerBps,
      maker_fee_bps: fees.makerBps,
    });
  }
  async feePool(): Promise<bigint> {
    return BigInt(JSON.parse((await invoke(this.cli(this.ex.admin), 'fee_pool', {}, { send: false })).out));
  }
  /** v8: collateral currently reserved for resting wallet buy orders (the contract view; 0 on earlier versions). */
  async reservedTotal(): Promise<bigint> {
    return BigInt(JSON.parse((await invoke(this.cli(this.ex.admin), 'reserved_total', {}, { send: false })).out));
  }
  async feePaid(hash: string): Promise<bigint> {
    return BigInt(
      JSON.parse((await invoke(this.cli(this.ex.admin), 'fee_paid', { order_hash: hash }, { send: false })).out),
    );
  }
  withdrawFees(to: string, amount: bigint) {
    return invoke(this.cli(this.ex.admin), 'withdraw_fees', { to, amount: amount.toString() });
  }
  readonly name: string = 'stellar-cli'; // SettlementTransport (the original direct-submission transport)
  constructor(readonly ex: ExCfg) {
    super(ex);
  }
  private cli(source: string): CliCfg {
    return { configDir: this.ex.configDir, contractId: this.ex.contractId, network: this.ex.network, source };
  }
  registerKey(source: string, user: string, keyHex: string) {
    return invoke(this.cli(source), 'register_key', { user, key: keyHex });
  }
  async tradingKey(user: string): Promise<string | null> {
    const r = JSON.parse((await invoke(this.cli(this.ex.admin), 'trading_key', { user }, { send: false })).out);
    return r ?? null;
  }
  async filledQty(hash: string): Promise<bigint> {
    return BigInt(
      JSON.parse((await invoke(this.cli(this.ex.admin), 'filled', { order_hash: hash }, { send: false })).out),
    );
  }
  async fillUsed(fillId: string): Promise<boolean> {
    return (
      JSON.parse((await invoke(this.cli(this.ex.admin), 'fill_used', { fill_id: fillId }, { send: false })).out) ===
      true
    );
  }
  async orderHashOnChain(o: Order): Promise<string> {
    return JSON.parse((await invoke(this.cli(this.ex.admin), 'order_hash', { order: ordArg(o) }, { send: false })).out);
  }
  cancelOrder(source: string, maker: string, o: Order) {
    return invoke(this.cli(source), 'cancel_order', { maker, order: ordArg(o) });
  }
  cancelAllBefore(source: string, maker: string, n: bigint) {
    return invoke(this.cli(source), 'cancel_all_before', { maker, n: num(n) });
  }
  settleTrade(fillId: string, buy: SignedOrder, sell: SignedOrder, qty: bigint, price: bigint, taker: 0 | 1 = 0) {
    return invoke(this.cli(this.ex.matcher), 'settle_trade', {
      fill_id: fillId,
      buy: so(buy),
      sell: so(sell),
      qty: qty.toString(),
      price: num(price),
      taker,
    });
  }
  settleMint(fillId: string, buyYes: SignedOrder, buyNo: SignedOrder, qty: bigint, priceYes: bigint, taker: 0 | 1 = 0) {
    return invoke(this.cli(this.ex.matcher), 'settle_mint', {
      fill_id: fillId,
      buy_yes: so(buyYes),
      buy_no: so(buyNo),
      qty: qty.toString(),
      price_yes: num(priceYes),
      taker,
    });
  }
  settleMerge(
    fillId: string,
    sellYes: SignedOrder,
    sellNo: SignedOrder,
    qty: bigint,
    priceYes: bigint,
    taker: 0 | 1 = 0,
  ) {
    return invoke(this.cli(this.ex.matcher), 'settle_merge', {
      fill_id: fillId,
      sell_yes: so(sellYes),
      sell_no: so(sellNo),
      qty: qty.toString(),
      price_yes: num(priceYes),
      taker,
    });
  }
  // ---- v5 ----
  /** Atomic batch: all fills settle or none do. `submitter` is the matcher or an approved submitter and also pays the fee. */
  settleBatch(submitter: string, fills: Fill[]) {
    return invoke(this.cli(submitter), 'settle_batch', {
      submitter: this.addrCache.get(submitter) ?? submitter,
      fills: batchArg(fills),
    });
  }
  /** Unsigned transaction for the batch (for resource simulation); nothing is sent. */
  buildBatch(submitter: string, fills: Fill[]) {
    return invoke(
      this.cli(submitter),
      'settle_batch',
      { submitter: this.addrCache.get(submitter) ?? submitter, fills: batchArg(fills) },
      { send: false, build: true },
    );
  }
  readonly addrCache = new Map<string, string>();
  async primeAddr(name: string) {
    const a = await this.addr(name);
    this.addrCache.set(name, a);
    return a;
  }
  proposeSubmitter(addr: string) {
    return invoke(this.cli(this.ex.admin), 'propose_submitter', { new_submitter: addr });
  }
  activateSubmitter(source: string) {
    return invoke(this.cli(source), 'activate_submitter', {});
  }
  removeSubmitter(addr: string) {
    return invoke(this.cli(this.ex.admin), 'remove_submitter', { submitter: addr });
  }
  async submitters(): Promise<string[]> {
    return JSON.parse((await invoke(this.cli(this.ex.admin), 'submitters', {}, { send: false })).out);
  }
}
export { ContractError };
