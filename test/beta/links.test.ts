// The transaction of a trade that was settled while the server was away is found in the contract's events.
import { describe, expect, it } from 'vitest';
import { xdr } from '@stellar/stellar-sdk';
import { findLinks } from '../../src/beta/links.js';
const R = 'ab'.repeat(32),
  id = (n: number) => n.toString(16).padStart(64, '0'),
  event = (n: number, tx: string) => ({
    txHash: tx,
    value: xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('fill_id'), val: xdr.ScVal.scvBytes(Buffer.from(id(n), 'hex')) }),
    ]),
  });
const cursor = (ledger: number) => `${(BigInt(ledger) << 32n).toString().padStart(19, '0')}-0000000001`;
describe('links of trades', () => {
  it('reads page by page, sets only what is missing and stops at the newest ledger', async () => {
    const set: [string, string][] = [],
      asked: any[] = [];
    const store = {
      missingLinks: async () => [
        { fillId: id(1), roundId: R, matchedMs: 1_000_000 },
        { fillId: id(2), roundId: R, matchedMs: 1_450_000 },
        { fillId: id(3), roundId: R, matchedMs: 1_450_000 },
      ],
      setLink: async (f: string, t: string) => void set.push([f, t]),
    };
    const server = {
      getLatestLedger: async () => ({ sequence: 5000 }),
      getEvents: async (q: any) => {
        asked.push(q);
        return q.cursor
          ? { events: [event(2, 'tx2')], cursor: cursor(5000) }
          : { events: [event(9, 'other'), event(1, 'tx1')], cursor: cursor(4900) };
      },
    };
    expect(await findLinks(store, server as never, 'C', 1_900_000)).toBe(2);
    expect(set).toEqual([
      [id(1), 'tx1'],
      [id(2), 'tx2'],
    ]);
    expect(asked.length).toBe(2);
    expect(asked[0].startLedger).toBe(5000 - 200 - 60);
  });
  it('asks nothing when nothing is missing', async () => {
    const no = () => Promise.reject(new Error('asked'));
    expect(
      await findLinks(
        { missingLinks: async () => [], setLink: no },
        { getEvents: no, getLatestLedger: no } as never,
        'C',
      ),
    ).toBe(0);
  });
});
