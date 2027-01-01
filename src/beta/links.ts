// The Stellar transaction of a trade that was settled while the server was away: it is not in our records then, but the contract publishes an event for every trade, and its transaction is there.
import { scValToNative, xdr, type rpc } from '@stellar/stellar-sdk';
export interface Missing {
  fillId: string;
  roundId: string;
  matchedMs: number;
}
export interface LinkStore {
  /** settled trades without a transaction, not older than the network keeps its events */
  missingLinks(): Promise<Missing[]>;
  setLink(fillId: string, tx: string): Promise<void>;
}
/** Returns how many links were found. */
export async function findLinks(
  store: LinkStore,
  server: Pick<rpc.Server, 'getEvents' | 'getLatestLedger'>,
  contract: string,
  nowMs = Date.now(),
): Promise<number> {
  const rounds = new Map<string, Missing[]>();
  for (const m of await store.missingLinks()) rounds.set(m.roundId, [...(rounds.get(m.roundId) ?? []), m]);
  if (!rounds.size) return 0;
  const last = (await server.getLatestLedger()).sequence;
  let found = 0;
  for (const [round, list] of rounds) {
    const open = new Set(list.map((m) => m.fillId)),
      ageS = Math.max(0, nowMs - Math.min(...list.map((m) => m.matchedMs))) / 1000,
      filters = [
        {
          type: 'contract' as const,
          contractIds: [contract],
          topics: [
            [
              xdr.ScVal.scvSymbol('fill').toXDR('base64'),
              xdr.ScVal.scvBytes(Buffer.from(round, 'hex')).toXDR('base64'),
            ],
          ],
        },
      ];
    let cursor: string | null = null;
    for (let page = 0; page < 60 && open.size; page++) {
      // a ledger takes about five seconds; some more, to be sure to begin before the trade
      const r: rpc.Api.GetEventsResponse = await server.getEvents(
        cursor
          ? { filters, cursor, limit: 1000 }
          : { filters, startLedger: Math.max(1, last - Math.ceil(ageS / 4.5) - 60), limit: 1000 },
      );
      for (const e of r.events) {
        const id = Buffer.from((scValToNative(e.value) as { fill_id: Uint8Array }).fill_id).toString('hex');
        if (!open.delete(id)) continue;
        await store.setLink(id, e.txHash);
        found++;
      }
      // the cursor ends with the last ledger that was looked at
      const at = Number(BigInt(r.cursor.split('-')[0]!) >> 32n);
      if (r.cursor === cursor || (r.events.length < 1000 && at >= last)) break;
      cursor = r.cursor;
    }
  }
  return found;
}
