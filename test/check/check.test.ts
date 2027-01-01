// The public checker: an honest record passes; every way of cheating we could think of is found.
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Gateway } from '../../src/clob/journal.js';
import { chainHash, dec, enc, GENESIS, parseJournal } from '../../src/clob/journalText.js';
import type { Effect, Ev } from '../../src/clob/engine.js';
import { signCancel, signOrder, type Order } from '../../src/clob/message.js';
import { maxPossibleFee } from '../../src/clob/fees.js';
import { check, type CheckInput, type RecordInfo } from '../../src/check/check.js';
import { receiptOk, receiptSeed, receiptSigner, receiptText, type Receipt } from '../../src/check/receipt.js';
import { receiptOk as webOk, receiptText as webText, type Config } from '../../web/client/nostrax.js';
import { DOMAIN, KEYS, MARKET } from '../clob/helpers.js';
const D = { ...DOMAIN, tag: 'PMORDER3' as const },
  T = 1_800_000_000,
  END = T + 300,
  U = 10_000_000n,
  RK = receiptSigner(receiptSeed('seed', 'x'));
function honest() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'check-')), 'j.jsonl'),
    gw = Gateway.open(
      file,
      { domain: D, marketId: MARKET, takerFeeBps: 200, makerFeeBps: 0, cutoff: END, softCloseS: 60 },
      undefined,
      { noFsync: true },
    );
  let nonce = 1n,
    ts = T;
  const fills: { fillId: string; state: string; tx: string; qty: string; price: number }[] = [],
    txs = new Map<string, string>(),
    receipts: Receipt[] = [];
  const put = (e: Ev): Effect[] => {
    const eff = gw.submit(e);
    for (const x of eff)
      if (x.e === 'FILL') {
        const tx = String(fills.length).padStart(64, '0');
        fills.push({
          fillId: x.fill.fillId,
          state: 'SETTLED',
          tx,
          qty: String(x.fill.qty),
          price: Number(x.fill.price),
        });
        txs.set(tx, `00${x.fill.a.sig}ff${x.fill.b.sig}`);
      }
    return eff;
  };
  for (const n of ['alice', 'bob', 'carol'])
    put({ t: 'SYNC', ts, maker: n, key: KEYS[n]!.publicKey, balance: String(1000n * U), shares0: '0', shares1: '0' });
  const order = (who: string, outcome: 0 | 1, price: bigint, qty: bigint, tif: 'GTC' | 'IOC') => {
    const o: Order = {
        marketId: MARKET,
        maker: who,
        outcome,
        side: 0,
        price,
        qty,
        expiry: BigInt(END),
        nonce: nonce++,
        maxFee: maxPossibleFee(200, qty),
      },
      eff = put({ t: 'ORDER', ts: ts++, signed: signOrder(D, KEYS[who]!, o), tif, postOnly: false }),
      a = eff.find((x) => x.e === 'ACCEPTED') as { hash: string };
    receipts.push(
      RK.sign({
        network: D.networkId,
        contract: D.contractId,
        roundId: MARKET,
        orderHash: a.hash,
        ...gw.journal.last,
        fills: eff.flatMap((x) => (x.e === 'FILL' ? [x.fill.fillId] : [])),
        at: ts * 1000,
      }),
    );
    return a.hash;
  };
  order('alice', 0, 520_000n, 30n * U, 'GTC');
  order('bob', 1, 500_000n, 10n * U, 'IOC');
  order('carol', 1, 480_000n, 25n * U, 'IOC');
  const h = order('alice', 0, 400_000n, 5n * U, 'GTC');
  put({ t: 'CANCEL', ts: ts++, hash: h, sig: signCancel(KEYS['alice']!, h) });
  const h2 = order('bob', 0, 300_000n, 5n * U, 'GTC');
  put({ t: 'DROP', ts: ts++, hash: h2, reason: 'SERVICE_RESTART' });
  put({ t: 'TICK', ts: END - 60 });
  gw.journal.close();
  const info: RecordInfo = {
    roundId: MARKET,
    title: 'BTC Up or Down',
    startS: T,
    endS: END,
    softCloseS: 60,
    takerFeeBps: 200,
    makerFeeBps: 0,
    networkId: D.networkId,
    contract: D.contractId,
    receiptKey: RK.publicKey,
    fills,
  };
  return {
    info,
    record: fs.readFileSync(file, 'utf8'),
    receipts,
    tx: async (x: string) => (txs.has(x) ? { ok: true, body: txs.get(x)! } : null),
  } satisfies CheckInput;
}
/** what a dishonest operator would do: change the entries and seal the whole record again */
const reseal = (record: string, f: (e: Ev[]) => Ev[]) => {
  let p = GENESIS;
  return f(parseJournal(record).events)
    .map((e, i) => {
      const b = enc(e),
        h = chainHash(p, i + 1, b),
        l = `${i + 1}\t${p}\t${h}\t${b}\n`;
      p = h;
      return l;
    })
    .join('');
};
const failed = async (i: CheckInput) => {
  const r = await check(i);
  expect(r.ok).toBe(false);
  return r.steps
    .filter((s) => !s.ok)
    .map((s) => s.name)
    .join('|');
};
describe('public check of a finished market', () => {
  const h = honest();
  it('an honest record passes, with counts', async () => {
    const r = await check(h);
    expect(r.steps.filter((s) => !s.ok)).toEqual([]);
    expect(r).toMatchObject({
      ok: true,
      trades: 2,
      settled: 2,
      voided: 0,
      orders: 5,
      refused: 0,
      removed: { SERVICE_RESTART: 1 },
    });
    expect(r.steps).toHaveLength(5);
  });
  it('without receipts the other four steps are checked', async () => {
    const r = await check({ ...h, receipts: [] });
    expect(r.ok).toBe(true);
    expect(r.steps).toHaveLength(4);
  });
  it('a changed letter breaks the seal', async () => {
    expect(await failed({ ...h, record: h.record.replace('"tif":"IOC"', '"tif":"GTC"') })).toMatch(/complete/);
    expect(await failed({ ...h, record: '' })).toMatch(/complete/);
  });
  it('an order left out, moved or changed, the record sealed again: the receipt of its owner shows it', async () => {
    const drop = reseal(h.record, (e) => e.filter((_x, i) => i !== h.receipts[2]!.entry - 1));
    expect(await failed({ ...h, record: drop })).toMatch(/receipts/);
    const swap = reseal(h.record, (e) => {
      const a = h.receipts[1]!.entry - 1,
        b = h.receipts[2]!.entry - 1,
        x = [...e];
      [x[a], x[b]] = [{ ...e[b]!, ts: e[a]!.ts } as Ev, { ...e[a]!, ts: e[b]!.ts } as Ev];
      return x;
    });
    expect(await failed({ ...h, record: swap })).toMatch(/receipts/);
    /* even when all trades and the list are made to fit again, the owner of the missing order can prove it */
    const quiet = reseal(h.record, (e) => e.filter((_x, i) => i !== h.receipts[2]!.entry - 1));
    const names = await failed({ ...h, record: quiet, info: { ...h.info, fills: h.info.fills.slice(0, 1) } });
    expect(names).toBe('Your receipts fit the record');
  });
  it('an order with a changed price is not signed by its owner any more, so its trade is gone', async () => {
    const x = reseal(h.record, (e) =>
      e.map((v, i) =>
        i === h.receipts[2]!.entry - 1 && v.t === 'ORDER'
          ? { ...v, signed: { ...v.signed, order: { ...v.signed.order, price: 490_000n } } }
          : v,
      ),
    );
    expect(await failed({ ...h, record: x, receipts: [] })).toMatch(/exactly those/);
  });
  it('the list of trades: missing, invented, other price or size, unfinished', async () => {
    const f = h.info.fills,
      go = (fills: typeof f) => failed({ ...h, info: { ...h.info, fills } });
    for (const x of [
      f.slice(1),
      [...f, { ...f[0]!, fillId: 'ee'.repeat(32) }],
      [{ ...f[0]!, price: f[0]!.price + 1 }, f[1]!],
      [{ ...f[0]!, qty: '1' }, f[1]!],
      [{ ...f[0]!, state: 'PENDING' }, f[1]!],
    ])
      expect(await go(x)).toMatch(/exactly those/);
  });
  it('Stellar: missing, failed or foreign transaction, or no answer', async () => {
    for (const tx of [
      async () => null,
      async (x: string) => ({ ...(await h.tx(x))!, ok: false }),
      async () => ({ ok: true, body: 'aa'.repeat(200) }),
    ])
      expect(await failed({ ...h, tx })).toBe('Every trade is on Stellar');
    let n = 0;
    expect(
      (
        await check({
          ...h,
          tx: async (x) => {
            if (n++ < 2) throw new Error('busy');
            return h.tx(x);
          },
        })
      ).ok,
    ).toBe(true);
  });
  it('receipts: forged, of another contract, or promising a trade that is not there', async () => {
    const r = h.receipts[1]!,
      { sig: _s, ...body } = r,
      go = (x: Receipt) => failed({ ...h, receipts: [x] });
    expect(await go({ ...r, at: r.at + 1 })).toMatch(/receipts/);
    expect(await go(receiptSigner(receiptSeed('other')).sign(body))).toMatch(/receipts/);
    expect(await go(RK.sign({ ...body, contract: 'C' }))).toMatch(/receipts/);
    expect(await go(RK.sign({ ...body, fills: ['ab'] }))).toMatch(/receipts/);
    expect(await go(RK.sign({ ...body, orderHash: '00'.repeat(32) }))).toMatch(/receipts/);
  });
  it('a match that was never booked is counted, and only when the record says why', async () => {
    const n = h.receipts[2]!.entry,
      f = h.info.fills.slice(0, 1),
      rec = reseal(h.record, (e) => [
        ...e.slice(0, n),
        { t: 'DROP', ts: e[n - 1]!.ts, hash: h.receipts[2]!.orderHash, reason: 'PROVISIONAL_DEPTH' },
        ...e.slice(n),
      ]);
    const r = await check({ ...h, record: rec, receipts: [], info: { ...h.info, fills: f } });
    expect(r).toMatchObject({ ok: true, trades: 1, voided: 1 });
    expect(await failed({ ...h, receipts: [], info: { ...h.info, fills: f } })).toMatch(/exactly those/);
  });
  it('browser client and server agree about receipts', () => {
    const r = h.receipts[1]!,
      c = { networkId: D.networkId, contract: D.contractId, receiptKey: RK.publicKey } as unknown as Config;
    expect(webText(r)).toBe(receiptText(r));
    expect(receiptOk(RK.publicKey, r)).toBe(true);
    expect(webOk(c, r, r.orderHash)).toBe(true);
    expect(webOk(c, r, '00'.repeat(32))).toBe(false);
    expect(webOk(c, { ...r, entry: r.entry + 1 }, r.orderHash)).toBe(false);
    expect(webOk({ ...c, receiptKey: '' }, r, r.orderHash)).toBe(false);
    expect(receiptSeed('a', '1')).not.toBe(receiptSeed('a', '2'));
  });
  describe('the program for the browser', () => {
    let web: { check: typeof check };
    beforeAll(async () => {
      const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'web-')), 'check.mjs');
      const { buildChecker } = await import('../../scripts/checker-build.mjs' as string);
      await buildChecker(f, 'src/check/check.ts', 'esm');
      web = await import(pathToFileURL(f).href);
    }, 30_000);
    it('gives the same report as the server program, honest or not', async () => {
      expect(await web.check(h)).toEqual(await check(h));
      const x = { ...h, record: reseal(h.record, (e) => e.filter((_v, i) => i !== h.receipts[2]!.entry - 1)) };
      expect(await web.check(x)).toEqual(await check(x));
      const y = {
        ...h,
        record: reseal(h.record, (e) =>
          e.map((v) =>
            v.t === 'ORDER' ? { ...v, signed: { ...v.signed, sig: v.signed.sig.replace(/^../, '00') } } : v,
          ),
        ),
      };
      const a = await web.check(y);
      expect(a).toEqual(await check(y));
      expect(a.refused).toBeGreaterThan(0);
    });
  });
  it('the text of a journal survives reading and writing', () => {
    const { events } = parseJournal(h.record);
    expect(reseal(h.record, (e) => e)).toBe(h.record);
    expect(dec(enc(events[3]))).toEqual(events[3]);
  });
});
