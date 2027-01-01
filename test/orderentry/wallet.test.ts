import { describe, it, expect } from 'vitest';
import { mkService, order, hashOf, walletOrder, walletCancelSig, U, keys, M1 } from './helpers.js';
import { signOrder, orderHash, isWalletOrder } from '../../src/clob/message.js';
import { DOMAIN } from '../clob/helpers.js';

const setup = () => {
  const x = mkService({ wallet: true, fees: { taker: 200, maker: 0 }, minOrderValue: 0n });
  x.addUser('mm', 5000n);
  x.addWallet('wal');
  x.addWallet('wal2');
  x.chain.giveShares(M1, 'mm', 0, 500n * U);
  return x;
};
const whash = (maker: string, so: ReturnType<typeof walletOrder>) =>
  orderHash(DOMAIN, so.order, keys[maker]!.publicKey);
const flush = () => new Promise((r) => setTimeout(r, 5));

describe('wallet-funded orders in the order-entry service (Phase 4.2)', () => {
  it('reserves BEFORE admission: a refused reservation puts nothing on the book', async () => {
    const x = setup();
    x.reservations.refuse.add('wal');
    const r = await x.svc.submit(x.apiKeys['wal']!, {
      clientOrderId: 'a',
      signed: walletOrder('wal', M1, 0, 0, 500_000n, 10n, { maxFee: 5n * U }),
    });
    expect(r).toMatchObject({ ok: false, code: 'INSUFFICIENT_FUNDS' });
    const b = x.svc.book(M1);
    expect(b.ok && b.bids.length).toBe(0);
    expect(x.svc.walletReservationCount()).toBe(0);
  });
  it('a reserved buy rests with exactly its reservation as funds and is refunded after a signed cancel', async () => {
    const x = setup();
    const so = walletOrder('wal', M1, 0, 0, 500_000n, 10n, { maxFee: 5n * U });
    const r = await x.svc.submit(x.apiKeys['wal']!, { clientOrderId: 'a', signed: so });
    expect(r.ok).toBe(true);
    expect(x.reservations.reserved.size).toBe(1);
    expect(x.svc.checkInvariants()).toEqual([]);
    const h = whash('wal', so);
    // an attacker-signed or plain-key cancel is refused and nothing is released
    expect(await x.svc.cancel(x.apiKeys['wal']!, { marketId: M1, hash: h, sig: 'ab'.repeat(32) })).toMatchObject({
      ok: false,
    });
    await flush();
    expect(x.reservations.released.size).toBe(0);
    expect((await x.svc.cancel(x.apiKeys['wal']!, { marketId: M1, hash: h, sig: walletCancelSig('wal', h) })).ok).toBe(
      true,
    );
    await flush();
    expect(x.reservations.released.has(h)).toBe(true);
    expect(x.svc.walletReservationCount()).toBe(0);
    expect(x.svc.checkInvariants()).toEqual([]);
    const bal = x.svc.balances(x.apiKeys['wal']!);
    expect(bal.ok && bal.confirmedCash).toBe('0');
  });
  it('fill: reservation consumed, refund only AFTER settlement, wallet seller proceeds never become spendable cash', async () => {
    const x = setup();
    const buy = walletOrder('wal', M1, 0, 0, 600_000n, 10n, { maxFee: 5n * U });
    expect((await x.svc.submit(x.apiKeys['wal']!, { clientOrderId: 'b', signed: buy })).ok).toBe(true);
    const sell = order('mm', M1, 0, 1, 500_000n, 10n, { maxFee: 5n * U });
    const r = await x.svc.submit(x.apiKeys['mm']!, { clientOrderId: 's', signed: sell });
    expect(r.ok && r.fills.length).toBe(1);
    await flush();
    expect(x.reservations.released.size).toBe(0); // fill still unsettled: refunding now would break it
    x.settle.settleAll();
    await flush();
    expect(x.reservations.released.has(whash('wal', buy))).toBe(true);
    expect(x.svc.walletReservationCount()).toBe(0);
    expect(x.svc.checkInvariants()).toEqual([]);
    const pos = x.svc.positions(x.apiKeys['wal']!);
    expect(pos.ok && pos.positions[0]!.confirmedYes).toBe((10n * U).toString());
    const bal = x.svc.balances(x.apiKeys['wal']!);
    expect(bal.ok && bal.confirmedCash).toBe('0');
  });
  it('a wallet SELLER is reserved (shares locked), paid directly, and its proceeds are not credited internally', async () => {
    const x = setup();
    x.chain.giveShares(M1, 'wal2', 0, 50n * U);
    const sell = walletOrder('wal2', M1, 0, 1, 500_000n, 10n, { maxFee: 5n * U });
    expect((await x.svc.submit(x.apiKeys['wal2']!, { clientOrderId: 's', signed: sell })).ok).toBe(true);
    expect(x.reservations.reserved.size).toBe(1);
    const r = await x.svc.submit(x.apiKeys['mm']!, {
      clientOrderId: 'b',
      signed: order('mm', M1, 0, 0, 600_000n, 10n, { maxFee: 5n * U }),
    });
    expect(r.ok && r.fills.length).toBe(1);
    x.settle.settleAll();
    await flush();
    const bal = x.svc.balances(x.apiKeys['wal2']!);
    expect(bal.ok && bal.confirmedCash).toBe('0');
    expect(x.svc.checkInvariants()).toEqual([]);
    expect(x.reservations.released.has(whash('wal2', sell))).toBe(true);
  });
  it('a failed fill drops both orders and refunds after the failure is final', async () => {
    const x = setup();
    const buy = walletOrder('wal', M1, 0, 0, 600_000n, 10n, { maxFee: 5n * U });
    await x.svc.submit(x.apiKeys['wal']!, { clientOrderId: 'b', signed: buy });
    await x.svc.submit(x.apiKeys['mm']!, {
      clientOrderId: 's',
      signed: order('mm', M1, 0, 1, 500_000n, 10n, { maxFee: 5n * U }),
    });
    x.settle.failAll('InsufficientShares');
    await flush();
    expect(x.reservations.released.has(whash('wal', buy))).toBe(true);
    expect(x.svc.checkInvariants()).toEqual([]);
    const bal = x.svc.balances(x.apiKeys['wal']!);
    expect(bal.ok && bal.confirmedCash).toBe('0');
  });
  it('scheme mixing is refused: wallet accounts need wallet orders, prefunded accounts cannot use the wallet flag; plain-key signatures never satisfy the wallet flag', async () => {
    const x = setup();
    expect(
      await x.svc.submit(x.apiKeys['wal']!, { clientOrderId: 'a', signed: order('wal', M1, 0, 0, 500_000n, 1n) }),
    ).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(
      await x.svc.submit(x.apiKeys['mm']!, { clientOrderId: 'b', signed: walletOrder('mm', M1, 0, 0, 500_000n, 1n) }),
    ).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    const o = walletOrder('wal', M1, 0, 0, 500_000n, 1n);
    const forged = signOrder(DOMAIN, keys['wal']!, o.order); // flag set, plain signature
    expect(isWalletOrder(forged.order)).toBe(true);
    expect(await x.svc.submit(x.apiKeys['wal']!, { clientOrderId: 'c', signed: forged })).toMatchObject({
      ok: false,
      code: 'BAD_SIGNATURE',
    });
    expect(x.reservations.calls.reserve).toBe(0); // no chain call was spent on any of them
  });
  it('caps simultaneously open wallet orders and refuses a re-submitted signed order', async () => {
    const x = mkService({ wallet: true, maxOpenWalletOrders: 2 });
    x.addWallet('wal');
    const o1 = walletOrder('wal', M1, 0, 0, 400_000n, 1n),
      o2 = walletOrder('wal', M1, 0, 0, 410_000n, 1n),
      o3 = walletOrder('wal', M1, 0, 0, 420_000n, 1n);
    expect((await x.svc.submit(x.apiKeys['wal']!, { clientOrderId: '1', signed: o1 })).ok).toBe(true);
    expect(await x.svc.submit(x.apiKeys['wal']!, { clientOrderId: '1b', signed: o1 })).toMatchObject({
      ok: false,
      code: 'IDEMPOTENCY_CONFLICT',
    });
    expect((await x.svc.submit(x.apiKeys['wal']!, { clientOrderId: '2', signed: o2 })).ok).toBe(true);
    expect(await x.svc.submit(x.apiKeys['wal']!, { clientOrderId: '3', signed: o3 })).toMatchObject({
      ok: false,
      code: 'QUEUE_LIMIT',
    });
  });
  it('IOC remainder and expiry end the order and refund the reservation', async () => {
    const x = setup();
    const ioc = walletOrder('wal', M1, 0, 0, 500_000n, 10n, { maxFee: 5n * U });
    const r = await x.svc.submit(x.apiKeys['wal']!, { clientOrderId: 'i', signed: ioc, tif: 'IOC' });
    expect(r.ok && r.status).toBe('CANCELLED');
    await flush();
    expect(x.reservations.released.has(whash('wal', ioc))).toBe(true);
    expect(x.svc.checkInvariants()).toEqual([]);
    const ex = walletOrder('wal', M1, 0, 0, 450_000n, 5n, { maxFee: 5n * U, expiry: BigInt(x.clock.s + 60) });
    await x.svc.submit(x.apiKeys['wal']!, { clientOrderId: 'e', signed: ex });
    x.clock.adv(120_000);
    x.svc.tick();
    await flush();
    expect(x.reservations.released.has(whash('wal', ex))).toBe(true);
    expect(x.svc.walletReservationCount()).toBe(0);
  });
});
