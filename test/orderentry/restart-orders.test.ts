// An update or a crash must not cost anybody a waiting order: the same book comes back, covered by confirmed money, and nothing trades twice.
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mkService, order, hashOf, cancelSig, U, M1, M2 } from './helpers.js';

type Svc = ReturnType<typeof mkService>;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function world(over: Parameters<typeof mkService>[0] = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rst-'));
  dirs.push(dir);
  const mk = (shared?: { clock: Svc['clock']; chain: Svc['chain']; settle: Svc['settle'] }) =>
    mkService({
      markets: [{ id: M1 }, { id: M2 }],
      provisional: true,
      journalDir: dir,
      ...over,
      ...(shared ? { shared } : {}),
    });
  const users = ['alice', 'bob', 'carol'];
  const first = mk();
  for (const u of users) first.addUser(u, 100n);
  /** kill and start again: files, settlement table and chain survive, memory does not */
  const restart = async (old: Svc) => {
    const y = mk({ clock: old.clock, chain: old.chain, settle: old.settle });
    for (const u of users) y.addUser(u, 0n);
    return { y, rep: await y.svc.recover() };
  };
  return { first, restart };
}
let n = 0;
const put = async (x: Svc, who: string, o: ReturnType<typeof order>, tif: 'GTC' | 'IOC' = 'GTC') => {
  const r = await x.svc.submit(x.apiKeys[who]!, { clientOrderId: `r${n++}`, signed: o, tif });
  if (!r.ok) throw new Error(`${r.code} ${r.message}`);
  return hashOf(who, o);
};
const queue = (x: Svc, m: string) => {
  const e = x.svc.markets.get(m)!.eng;
  return [...e.bids, ...e.asks].map((r) => `${r.hash}:${r.rem}`);
};
const open = (x: Svc, who: string) => {
  const r = x.svc.openOrders(x.apiKeys[who]!);
  if (!r.ok) throw new Error(r.code);
  return r.orders;
};
const settleAll = (x: Svc) => {
  while (x.settle.queue.length) {
    const q = x.settle.queue.shift()!;
    x.svc.onSubmitted([q.f.fillId]);
    x.chain.apply(q.f);
    x.svc.onSettled(q.f, 'tx');
  }
};

describe('waiting orders over a restart', () => {
  it('keeps every order, its rest and its place in the queue; the money stays set aside', async () => {
    const { first, restart } = world();
    for (const who of ['bob', 'alice', 'carol']) await put(first, who, order(who, M1, 0, 0, 400_000n, 20n));
    await put(first, 'alice', order('alice', M2, 1, 0, 300_000n, 10n));
    const a = [queue(first, M1), queue(first, M2)];
    const before = first.svc.balances(first.apiKeys['alice']!);
    const { y, rep } = await restart(first);
    expect([queue(y, M1), queue(y, M2)]).toEqual(a);
    expect(rep).toMatchObject({ keptOrders: 4, droppedOrders: 0, unfundedOrders: 0, quarantined: 0 });
    expect(y.svc.balances(y.apiKeys['alice']!)).toEqual(before);
    // 100 - 8 - 3 = 89 free: an order for more than that is still refused
    const r = await y.svc.submit(y.apiKeys['alice']!, {
      clientOrderId: 'big',
      signed: order('alice', M1, 0, 0, 500_000n, 180n),
    });
    expect(r.ok).toBe(false);
    expect(y.svc.checkInvariants()).toEqual([]);
  });

  it('the first in the queue before the restart is the first to trade after it', async () => {
    const { first, restart } = world();
    const b = await put(first, 'bob', order('bob', M1, 0, 0, 400_000n, 5n));
    const a = await put(first, 'alice', order('alice', M1, 0, 0, 400_000n, 5n));
    first.chain.giveShares(M1, 'carol', 0, 50n * U);
    const { y } = await restart(first);
    await put(y, 'carol', order('carol', M1, 0, 1, 400_000n, 5n), 'IOC');
    expect(open(y, 'bob').map((o) => o.hash)).not.toContain(b);
    expect(open(y, 'alice').map((o) => o.hash)).toEqual([a]);
    settleAll(y);
    expect(y.chain.sh.get(`${M1}|bob|0`)).toBe(5n * U);
    expect(y.svc.checkInvariants()).toEqual([]);
  });

  it('a half-filled order keeps exactly its rest, also with the trade still unfinished, and never fills twice', async () => {
    const { first, restart } = world();
    first.chain.giveShares(M1, 'carol', 0, 50n * U);
    await first.svc.syncAccount('carol');
    const h = await put(first, 'alice', order('alice', M1, 0, 0, 400_000n, 20n));
    await put(first, 'carol', order('carol', M1, 0, 1, 400_000n, 8n), 'IOC');
    expect(first.settle.queue.length).toBe(1);
    let x = (await restart(first)).y;
    x = (await restart(x)).y; // two in a row
    const o = open(x, 'alice');
    expect(o.map((z) => [z.hash, z.rem, z.filled, z.status])).toEqual([[h, 12n * U, 8n * U, 'PARTIAL']]);
    settleAll(x);
    expect(x.chain.bal.get('alice')).toBe(100n * U - (8n * U * 4n) / 10n);
    await x.svc.syncAccount('carol');
    await put(x, 'carol', order('carol', M1, 0, 1, 400_000n, 30n), 'IOC');
    settleAll(x);
    expect(x.chain.sh.get(`${M1}|alice|0`)).toBe(20n * U); // 20 ordered, 20 received
    expect(open(x, 'alice')).toEqual([]);
    expect(x.svc.checkInvariants()).toEqual([]);
  });

  it('the owner can cancel a kept order and gets the money back', async () => {
    const { first, restart } = world();
    const h = await put(first, 'alice', order('alice', M1, 0, 0, 500_000n, 180n));
    const { y } = await restart(first);
    const c = await y.svc.cancel(y.apiKeys['alice']!, { marketId: M1, hash: h, sig: cancelSig('alice', h) });
    expect(c.ok).toBe(true);
    await put(y, 'alice', order('alice', M2, 0, 0, 500_000n, 190n));
    expect(y.svc.checkInvariants()).toEqual([]);
  });

  it('a cancelled order does not come back, and the same signed order is not taken twice', async () => {
    const { first, restart } = world();
    const gone = await put(first, 'alice', order('alice', M1, 0, 0, 400_000n, 5n));
    await first.svc.cancel(first.apiKeys['alice']!, { marketId: M1, hash: gone, sig: cancelSig('alice', gone) });
    const so = order('alice', M1, 0, 0, 450_000n, 5n);
    const h = await put(first, 'alice', so);
    const { y } = await restart(first);
    expect(open(y, 'alice').map((o) => o.hash)).toEqual([h]);
    const again = await y.svc.submit(y.apiKeys['alice']!, { clientOrderId: 'again', signed: so });
    expect(again.ok).toBe(false);
    expect(open(y, 'alice').length).toBe(1);
  });

  it('an order that expired during the pause is gone and its money is free', async () => {
    const { first, restart } = world();
    const t = BigInt(first.clock.s);
    await put(first, 'alice', order('alice', M1, 0, 0, 500_000n, 180n, { expiry: t + 60n }));
    const stay = await put(first, 'alice', order('alice', M2, 0, 0, 500_000n, 10n));
    first.clock.adv(120_000);
    const { y, rep } = await restart(first);
    expect(open(y, 'alice').map((o) => o.hash)).toEqual([stay]);
    expect(rep.unfundedOrders).toBe(0);
    await put(y, 'alice', order('alice', M1, 0, 0, 500_000n, 180n));
  });

  it('no waiting order survives the end of its market', async () => {
    const probe = mkService().clock.s + 3600; // the same end before and after the restart
    const { first, restart } = world({ markets: [{ id: M1, cutoffS: probe }, { id: M2 }] });
    await put(first, 'alice', order('alice', M1, 0, 0, 500_000n, 10n));
    first.clock.adv(3_700_000);
    const { y } = await restart(first);
    expect(open(y, 'alice')).toEqual([]);
    expect(y.svc.checkInvariants()).toEqual([]);
  });

  it('money that left the account meanwhile: the oldest covered order stays, the others are taken out with a reason', async () => {
    const { first, restart } = world();
    const old = await put(first, 'alice', order('alice', M1, 0, 0, 500_000n, 40n));
    const late = await put(first, 'alice', order('alice', M1, 0, 0, 500_000n, 100n));
    first.chain.bal.set('alice', 30n * U);
    const { y, rep } = await restart(first);
    expect(open(y, 'alice').map((o) => o.hash)).toEqual([old]);
    expect(rep.unfundedOrders).toBe(1);
    const s = y.svc.orderStatus(y.apiKeys['alice']!, late);
    expect(s.ok && [s.order.status, s.order.reason]).toEqual(['CANCELLED', 'UNFUNDED']);
    expect(y.svc.checkInvariants()).toEqual([]);
  });

  it('a sale stays only as far as the shares are there', async () => {
    const { first, restart } = world();
    first.chain.giveShares(M1, 'bob', 1, 10n * U);
    await first.svc.syncAccount('bob');
    const h = await put(first, 'bob', order('bob', M1, 1, 1, 700_000n, 10n));
    let x = (await restart(first)).y;
    expect(open(x, 'bob').map((o) => o.hash)).toEqual([h]);
    x.chain.sh.set(`${M1}|bob|1`, 4n * U);
    const r = await restart(x);
    x = r.y;
    expect(open(x, 'bob')).toEqual([]);
    expect(r.rep.unfundedOrders).toBe(1);
  });

  it('our own market makers start with fresh quotes, all other orders stay', async () => {
    const { first, restart } = world({ dropOnRestart: (id) => id === 'bob' });
    await put(first, 'bob', order('bob', M1, 0, 0, 400_000n, 5n));
    const a = await put(first, 'alice', order('alice', M1, 0, 0, 400_000n, 5n));
    const { y, rep } = await restart(first);
    expect(queue(y, M1)).toEqual([`${a}:${5n * U}`]);
    expect(rep).toMatchObject({ keptOrders: 1, droppedOrders: 1, unfundedOrders: 0 });
  });
});
