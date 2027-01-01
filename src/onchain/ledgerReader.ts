// Batched read-only chain view for the benchmark harness: Bal / Shares entries through getLedgerEntries (up to 200 keys per request) instead of one `stellar` CLI process per value.
// Same semantics as the contract getters: a missing entry is 0. An entry past its live-until ledger (archived) is refused, never reported as 0. Validated against the CLI getters by `validate`.
import { slotOf } from '../oracle/series.js';
import { Address, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
type Req = { key: xdr.LedgerKey; b64: string; ok: (v: unknown) => void; bad: (e: unknown) => void };
const ROUND_HEX = Buffer.from('PMUPDOWNRND1').toString('hex'),
  LISTED_HEX = Buffer.from('PMLISTED').toString('hex');
const isTemp = (id: string) =>
  (id.startsWith(ROUND_HEX) && id.slice(32, 34) !== '00') || (id.startsWith(LISTED_HEX) && id.slice(16, 18) !== '00');
const vec = (n: string, ...a: xdr.ScVal[]) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(n), ...a]),
  bytes = (h: string) => xdr.ScVal.scvBytes(Buffer.from(h, 'hex'));
export class LedgerReader {
  private q: Req[] = [];
  private timer: NodeJS.Timeout | null = null;
  requests = 0;
  constructor(
    private server: rpc.Server,
    private contractId: string,
  ) {}
  private async get(k: xdr.ScVal, temporary = false): Promise<bigint> {
    return BigInt(((await this.raw(k, temporary)) ?? 0n) as bigint);
  }
  /** the decoded value of an entry, or null if there is none */
  private raw(k: xdr.ScVal, temporary = false): Promise<unknown> {
    const key = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(this.contractId).toScAddress(),
        key: k,
        durability: temporary ? xdr.ContractDataDurability.temporary : xdr.ContractDataDurability.persistent,
      }),
    );
    return new Promise((ok, bad) => {
      this.q.push({ key, b64: key.toXDR('base64'), ok, bad });
      this.timer ??= setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, 5);
    });
  }
  /** up to four questions of 200 entries at the same time: after a restart everything is read at once */
  private async flush() {
    await Promise.all([1, 2, 3, 4].map(() => this.ask()));
  }
  private async ask() {
    while (this.q.length) {
      const part = this.q.splice(0, 200);
      try {
        const uniq = [...new Map(part.map((r) => [r.b64, r.key])).values()];
        let res: rpc.Api.GetLedgerEntriesResponse;
        for (let k = 0; ; k++) {
          try {
            this.requests++;
            res = await this.server.getLedgerEntries(...uniq);
            break;
          } catch (e) {
            if (k >= 5) throw e;
            await new Promise((r) => setTimeout(r, 500 * 2 ** k));
          }
        }
        const m = new Map(res.entries.map((e) => [e.key.toXDR('base64'), e]));
        for (const r of part) {
          const e = m.get(r.b64);
          if (!e) {
            r.ok(null);
            continue;
          }
          if (e.liveUntilLedgerSeq !== undefined && e.liveUntilLedgerSeq < res.latestLedger) {
            r.bad(new Error('ledger entry is archived'));
            continue;
          }
          if (e.val.type !== 'contractData') {
            r.bad(new Error('unexpected ledger entry type'));
            continue;
          }
          r.ok(scValToNative(e.val.contractData.val));
        }
      } catch (e) {
        for (const r of part) r.bad(e);
      }
    }
  }
  /** v6.6x: fees booked in one market (0 on earlier contracts, which have no such entry) */
  async marketFees(id: string): Promise<bigint> {
    const st = await this.state(id);
    if (st !== undefined) return st === null ? 0n : BigInt(st[4] as bigint);
    return this.get(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('MarketFees'), xdr.ScVal.scvBytes(Buffer.from(id, 'hex'))]));
  }
  /** all fees held by the contract: the shared pool + the per-market pools */
  async totalFees(ids: string[]): Promise<bigint> {
    const a = await Promise.all([this.fees(), ...ids.map((i) => this.marketFees(i))]);
    return a.reduce((x, y) => x + y, 0n);
  }
  /** protocol fee pool */
  fees(): Promise<bigint> {
    return this.get(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Fees')]));
  }
  balance(user: string): Promise<bigint> {
    return this.get(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Bal'), new Address(user).toScVal()]));
  }
  /** v6.7/v6.8: stored state of a round or listed market (null = none), undefined for ordinary markets. Field 4 = unswept fees, 2 = locked, 3 = paid. */
  async state(id: string): Promise<unknown[] | null | undefined> {
    const temp = isTemp(id);
    if (id.startsWith(LISTED_HEX)) return (await this.raw(vec('Listed', bytes(id)), temp)) as unknown[] | null;
    if (!id.startsWith(ROUND_HEX)) return undefined;
    const s = slotOf(id);
    if (s) {
      const h = (await this.raw(vec('Slot', xdr.ScVal.scvU32(s.series), xdr.ScVal.scvU32(s.slot)), true)) as
        [bigint, unknown[]] | null;
      if (h && Number(h[0]) === s.startS) return h[1];
    }
    return (await this.raw(vec('Round', bytes(id)), temp)) as unknown[] | null;
  }
  async shares(id: string, user: string, outcome: 0 | 1): Promise<bigint> {
    // a round with reused storage: the holder's slot entry counts only if it was written for THIS round, otherwise the round has its own entries
    const s = slotOf(id);
    if (s) {
      const h = (await this.raw(
        vec('SlotShares', xdr.ScVal.scvU32(s.series), xdr.ScVal.scvU32(s.slot), new Address(user).toScVal()),
        true,
      )) as [bigint, bigint, bigint] | null;
      if (h && Number(h[0]) === s.startS) return BigInt(h[1 + outcome] as bigint);
    }
    return this.get(
      xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol('Shares'),
        xdr.ScVal.scvBytes(Buffer.from(id, 'hex')),
        new Address(user).toScVal(),
        xdr.ScVal.scvU32(outcome),
      ]),
      /* rounds and listed markets carry their storage class in the id */
      isTemp(id),
    );
  }
}
