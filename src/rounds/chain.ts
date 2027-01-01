// Chain access of the round runner: reads round records in bulk, writes results (resolver key) and payouts (any funded key). Keys come from a callback and are never logged.
import {
  Address,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { slotOf } from '../oracle/series.js';
import { isListedId } from '../market/listed.js';
import type { RoundView } from './runner.js';
const b32 = (h: string) => xdr.ScVal.scvBytes(Buffer.from(h, 'hex')),
  u32 = (n: number) => nativeToScVal(n, { type: 'u32' });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export class RoundChain {
  private q = new Map<string, Promise<unknown>>();
  constructor(
    private server: rpc.Server,
    private contractId: string,
    private keys: {
      /** only for rounds that are not decided by the oracle */
      resolver?: () => Keypair;
      payer: () => Keypair;
    },
  ) {}
  private key(id: string) {
    const listed = isListedId(id);
    const temporary = (listed ? id.slice(16, 18) : id.slice(32, 34)) !== '00';
    return xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(this.contractId).toScAddress(),
        key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(listed ? 'Listed' : 'Round'), b32(id)]),
        durability: temporary ? xdr.ContractDataDurability.temporary : xdr.ContractDataDurability.persistent,
      }),
    );
  }
  private slotKey(series: number, slot: number) {
    return xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(this.contractId).toScAddress(),
        key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Slot'), u32(series), u32(slot)]),
        durability: xdr.ContractDataDurability.temporary,
      }),
    );
  }
  /** Rounds with reused storage live in their slot or, if it was busy, in their own entry. A round found in neither was never traded or is completely settled and has left its slot. */
  async readRounds(ids: string[]): Promise<Map<string, RoundView>> {
    const slotted = ids.map((i) => ({ i, s: slotOf(i) })).filter((x) => x.s);
    const out = await this.readOwn(ids);
    if (!slotted.length) return out;
    const keys = new Map(
      slotted.map((x) => {
        const k = this.slotKey(x.s!.series, x.s!.slot);
        return [k.toXDR('base64'), k] as const;
      }),
    );
    const held = new Map<string, [bigint, [number, number, bigint, bigint, bigint, bigint]]>();
    const r = await this.server.getLedgerEntries(...keys.values());
    for (const e of r.entries)
      if (e.val.type === 'contractData')
        held.set(e.key.toXDR('base64'), scValToNative(e.val.contractData.val) as never);
    for (const { i, s } of slotted) {
      const h = held.get(this.slotKey(s!.series, s!.slot).toXDR('base64'));
      if (h && Number(h[0]) === s!.startS)
        out.set(i, {
          status: h[1][0] === 1 ? 'ACTIVE' : h[1][0] === 2 ? 'RESOLVED' : 'VOID',
          locked: BigInt(h[1][2]),
          paid: BigInt(h[1][3]),
          ...(h[1][0] === 1 ? {} : { payoutYes: Number(h[1][1]) }),
        });
    }
    return out;
  }
  private async readOwn(ids: string[]): Promise<Map<string, RoundView>> {
    const out = new Map<string, RoundView>();
    if (!ids.length) return out;
    const by = new Map(ids.map((i) => [this.key(i).toXDR('base64'), i]));
    const r = await this.server.getLedgerEntries(...ids.map((i) => this.key(i)));
    for (const e of r.entries) {
      const id = by.get(e.key.toXDR('base64'));
      if (!id || e.val.type !== 'contractData') continue;
      const [st, yes, locked, paid] = scValToNative(e.val.contractData.val) as [number, number, bigint, bigint, bigint];
      out.set(id, {
        status: st === 1 ? 'ACTIVE' : st === 2 ? 'RESOLVED' : 'VOID',
        locked: BigInt(locked),
        paid: BigInt(paid),
        ...(st === 1 ? {} : { payoutYes: Number(yes) }),
      });
    }
    return out;
  }
  /** One transaction at a time per account. Throws unless the transaction is confirmed; the runner then re-reads the chain, so an unknown outcome is never assumed to be a failure or a success. */
  private send(
    kp: Keypair,
    fn: string,
    args: xdr.ScVal[],
    contract = this.contractId,
  ): Promise<{ tx: string; value: unknown }> {
    const k = kp.publicKey();
    const run = async () => {
      const tx = new TransactionBuilder(await this.server.getAccount(k), {
        fee: '1000',
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(new Contract(contract).call(fn, ...args))
        .setTimeout(45)
        .build();
      const p = await this.server.prepareTransaction(tx);
      p.sign(kp);
      const r = await this.server.sendTransaction(p);
      if (r.status !== 'PENDING' && r.status !== 'DUPLICATE') throw new Error(`${fn} not accepted: ${r.status}`);
      for (let i = 0; i < 55; i++) {
        await sleep(1000);
        const g = await this.server.getTransaction(r.hash);
        if (g.status === 'SUCCESS') return { tx: r.hash, value: g.returnValue ? scValToNative(g.returnValue) : null };
        if (g.status === 'FAILED') throw new Error(`${fn} failed on-chain`);
      }
      throw new Error(`${fn}: outcome unknown`);
    };
    const prev = this.q.get(k) ?? Promise.resolve();
    const next = prev.then(run, run);
    this.q.set(
      k,
      next.catch(() => undefined),
    );
    return next;
  }
  async resolve(v: { id: string; payoutYes: number }[]): Promise<void> {
    if (!this.keys.resolver) throw new Error('no result key');
    await this.send(this.keys.resolver(), 'resolve_rounds', [
      xdr.ScVal.scvVec(
        v.map((x) =>
          xdr.ScVal.scvMap([
            new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('id'), val: b32(x.id) }),
            new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('payout_yes'), val: u32(x.payoutYes) }),
          ]),
        ),
      ),
    ]);
  }
  /** v7.0 oracle rounds: the contract reads the prices itself. Works with any funded key. */
  async finalize(id: string): Promise<{ payoutYes: number; tx: string }> {
    const r = await this.send(this.keys.payer(), 'finalize_round', [b32(id)]);
    return { payoutYes: Number(r.value), tx: r.tx };
  }
  async expire(id: string): Promise<void> {
    await this.send(this.keys.payer(), 'void_expired', [b32(id)]);
  }
  /** price notebook (one-day rounds): copies Reflector's price of this mark; works with any funded key and cannot write another number */
  async keep(notebook: string, coin: string, atS: number): Promise<void> {
    await this.send(
      this.keys.payer(),
      'keep',
      [xdr.ScVal.scvSymbol(coin), nativeToScVal(BigInt(atS), { type: 'u64' })],
      notebook,
    );
  }
  async kept(notebook: string, coin: string, atS: number): Promise<boolean> {
    const k = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(notebook).toScAddress(),
        key: xdr.ScVal.scvVec([
          xdr.ScVal.scvSymbol('Kept'),
          xdr.ScVal.scvSymbol(coin),
          nativeToScVal(BigInt(atS), { type: 'u64' }),
        ]),
        durability: xdr.ContractDataDurability.temporary,
      }),
    );
    return (await this.server.getLedgerEntries(k)).entries.length > 0;
  }
  async payOut(id: string, users: string[]): Promise<void> {
    await this.send(this.keys.payer(), 'redeem_for', [
      b32(id),
      xdr.ScVal.scvVec(users.map((u) => new Address(u).toScVal())),
    ]);
  }
}
