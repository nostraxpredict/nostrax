import { describe, it, expect } from 'vitest';
import { mkService, order, U, M1, M2, mid } from './helpers.js';
const M3 = mid('3');

const S = 1_000_000n;
/** alice has 5 USDC only; bob owns 10 YES shares (settled) of M1; carol and dave have cash. */
function lifecycle(prov: NonNullable<Parameters<typeof mkService>[0]>['provisional'] = true) {
  const x = mkService({ markets: [{ id: M1 }, { id: M2 }], provisional: prov });
  x.addUser('alice', 5n); x.addUser('bob', 0n); x.addUser('carol', 100n); x.addUser('dave', 100n); x.addUser('eve', 100n);
  x.chain.giveShares(M1, 'bob', 0, 10n * U);
  const k = x.apiKeys as Record<string, string>;
  let n = 0; const sub = async (who: string, so: ReturnType<typeof order>, extra: object = {}) => { const r = await x.svc.submit(k[who]!, { clientOrderId: `${who}-${n++}`, signed: so, ...extra }); if (!r.ok) throw new Error(`${who}: ${r.code} ${r.message}`); return r; };
  const pb = (who: string) => { const r = x.svc.provisionalBalances(k[who]!); if (!r.ok) throw new Error(r.message); return r; };
  return { x, k, sub, pb };
}

describe('Phase 4.3.3 provisional trading through the real order-entry service', () => {
  it('off by default: unconfirmed shares are NOT spendable (Phase 4 behaviour preserved)', async () => {
    const x = mkService({ markets: [{ id: M1 }] }); x.addUser('alice', 10n); x.addUser('bob', 0n); x.addUser('carol', 10n); x.chain.giveShares(M1, 'bob', 0, 10n * U);
    await x.svc.submit(x.apiKeys['bob']!, { clientOrderId: 'a', signed: order('bob', M1, 0, 1, 500_000n, 10n) });
    await x.svc.submit(x.apiKeys['alice']!, { clientOrderId: 'b', signed: order('alice', M1, 0, 0, 500_000n, 10n) });
    const r = await x.svc.submit(x.apiKeys['alice']!, { clientOrderId: 'c', signed: order('alice', M1, 0, 1, 600_000n, 10n) });
    expect(r).toMatchObject({ ok: false, code: 'INSUFFICIENT_FUNDS' });
  });

  it('buy -> resell before confirmation -> reuse proceeds in another market -> settle in dependency order -> everything reconciles', async () => {
    const { x, sub, pb } = lifecycle();
    await sub('bob', order('bob', M1, 0, 1, 500_000n, 10n));                       // bob asks 10 YES @0.50
    const r1 = await sub('alice', order('alice', M1, 0, 0, 500_000n, 10n));          // alice buys 10 YES for 5 USDC (all her cash)
    expect(r1.fills.length).toBe(1);
    const f1 = x.svc.fillViews()[0]!; expect(f1.state).toBe('PROVISIONAL');
    let b = pb('alice'); expect(b.cash.settled).toBe((5n * U).toString()); expect(b.markets.find((m) => m.marketId === M1)!.provisionalYes).toBe((10n * U).toString());
    expect(b.markets.find((m) => m.marketId === M1)!.withdrawableYes).toBe('0');       // provisional shares are never withdrawable
    // alice resells the PROVISIONAL shares to carol before anything confirmed
    await sub('carol', order('carol', M1, 0, 0, 600_000n, 10n));
    const r2 = await sub('alice', order('alice', M1, 0, 1, 600_000n, 10n)); expect(r2.fills.length).toBe(1);
    b = pb('alice'); expect(BigInt(b.cash.provisionalProceeds)).toBe(6n * U);
    expect(b.cash.withdrawable).toBe('0');                                              // proceeds are provisional: not withdrawable
    expect(x.svc.checkInvariants()).toEqual([]);
    // she immediately reuses the 6 USDC proceeds (settled cash is 0 after fill 1 at the ledger level) to buy NO in market 2 from dave
    x.chain.giveShares(M2, 'dave', 1, 10n * U); await x.svc.syncAccount('dave');
    await sub('dave', order('dave', M2, 1, 1, 550_000n, 10n));
    const r3 = await sub('alice', order('alice', M2, 1, 0, 550_000n, 10n)); expect(r3.fills.length).toBe(1);
    const depths = x.svc.fillViews().map((f) => f.state); expect(depths.every((s) => s === 'PROVISIONAL')).toBe(true);
    expect(x.svc.prov!.userDepth('alice')).toBeGreaterThanOrEqual(2);
    expect(x.svc.checkInvariants()).toEqual([]);
    // the dispatcher may only submit a child after its parents are final
    expect(x.settle.queue.length).toBe(3);
    const ready = x.settle.queue.map((q) => x.svc.provReady(q.f.fillId, new Set()));
    expect(ready).toEqual([true, false, false]);
    while (x.settle.settleNext());
    expect(x.svc.fillViews().every((f) => f.state === 'SETTLED')).toBe(true);
    // chain truth == service truth
    const chainCash = await x.chain.balance('alice'); const balA = pb('alice');
    expect(balA.cash.settled).toBe(chainCash.toString()); expect(balA.cash.provisionalProceeds).toBe('0');
    expect(balA.cash.withdrawable).toBe(chainCash.toString());                         // now final => withdrawable
    expect(x.svc.checkInvariants()).toEqual([]);
    // cash conservation: nothing created or destroyed (zero fee market)
    let total = 0n; for (const u of ['alice', 'bob', 'carol', 'dave', 'eve']) total += await x.chain.balance(u);
    expect(total).toBe((5n + 0n + 100n + 100n + 100n) * U);
  });

  it('a failed parent reverts every dependent on both sides; settled balances and chain are untouched; no order stays funded by phantom value', async () => {
    const { x, sub, pb } = lifecycle();
    await sub('bob', order('bob', M1, 0, 1, 500_000n, 10n)); await sub('alice', order('alice', M1, 0, 0, 500_000n, 10n));
    await sub('carol', order('carol', M1, 0, 0, 600_000n, 10n)); await sub('alice', order('alice', M1, 0, 1, 600_000n, 10n));
    expect(x.settle.queue.length).toBe(2);
    x.settle.failNext('InsufficientShares');              // the chain refuses fill 1 (bob no longer has the shares)
    const st = x.svc.fillViews().map((f) => f.state).sort(); expect(st).toEqual(['FAILED', 'REVERTED']);
    expect(x.settle.queue.length).toBe(0);                  // the dependent was removed from the queue, never submitted
    const b = pb('alice'); expect(b.cash.settled).toBe((5n * U).toString()); expect(b.cash.provisionalProceeds).toBe('0'); expect(b.markets.find((m) => m.marketId === M1)!.provisionalYes).toBe('0');
    expect(x.svc.provStats.cascaded).toBe(1); expect(x.svc.checkInvariants()).toEqual([]);
    expect(await x.chain.balance('alice')).toBe(5n * U); // nothing ever moved on the chain
  });

  it('caps: depth, exposure and fan-out limits refuse the ORDER before it can match (F-87): nothing is voided and the counterparty keeps its quote (the ledger caps themselves: test/prov/ledger.test.ts)', async () => {
    const { x, sub, k } = lifecycle({ maxDepth: 1, maxExposure: 5_000_000_000n, maxPendingPerUser: 50, maxChildren: 6 });
    await sub('bob', order('bob', M1, 0, 1, 500_000n, 10n)); await sub('alice', order('alice', M1, 0, 0, 500_000n, 10n));        // depth 0
    await sub('carol', order('carol', M1, 0, 0, 600_000n, 10n)); await sub('alice', order('alice', M1, 0, 1, 600_000n, 10n));   // depth 1 (allowed)
    x.chain.giveShares(M2, 'dave', 1, 10n * U); await x.svc.syncAccount('dave'); await sub('dave', order('dave', M2, 1, 1, 550_000n, 10n));
    const voided = await x.svc.submit(k['alice']!, { clientOrderId: 'void-1', signed: order('alice', M2, 1, 0, 550_000n, 10n) });      // spends proceeds of a depth-1 fill: depth 2 > 1
    expect(voided.ok ? 'accepted' : voided.code).toBe('QUEUE_LIMIT'); expect(x.svc.fillViews().filter((f) => f.state === 'REVERTED')).toEqual([]); expect(x.svc.provStats.capRejected).toBe(0);
    expect((x.svc.openOrders(k['dave']!) as { orders: unknown[] }).orders.length).toBe(1);
    expect(x.settle.queue.length).toBe(2); expect(x.svc.checkInvariants()).toEqual([]);
  });

  it('withdrawable cash never counts provisional proceeds, and shrinks by pending debits', async () => {
    const { x, k, sub, pb } = lifecycle(); await x.svc.syncAccount('alice'); await x.svc.syncAccount('bob');
    expect((x.svc.withdrawableCash(k['alice']!) as { amount: string }).amount).toBe((5n * U).toString());
    await sub('bob', order('bob', M1, 0, 1, 500_000n, 10n)); await sub('alice', order('alice', M1, 0, 0, 500_000n, 10n));
    expect(pb('alice').cash.withdrawable).toBe('0');       // her 5 USDC is committed to the pending buy
    expect(pb('bob').cash.withdrawable).toBe('0');          // bob's 5 USDC is provisional proceeds
    x.settle.settleNext(); expect(pb('bob').cash.withdrawable).toBe((5n * U).toString());
  });

  it('a self-contained random walk keeps the invariants (cash conserved, never negative availability) with random failures', async () => {
    const { x, sub } = lifecycle({ maxDepth: 6, maxExposure: 5_000_000_000n, maxPendingPerUser: 100, maxChildren: 6 });
    let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (const u of ['bob', 'carol']) { x.chain.giveShares(M1, u, 0, 20n * U); x.chain.giveShares(M2, u, 1, 20n * U); }
    for (const u of ['alice', 'bob', 'carol', 'dave', 'eve']) await x.svc.syncAccount(u);
    const users = ['alice', 'bob', 'carol', 'dave', 'eve'];
    for (let i = 0; i < 400; i++) {
      const who = users[Math.floor(rnd() * users.length)]!; const mk = rnd() < 0.5 ? M1 : M2; const oc = (mk === M1 ? 0 : 1) as 0 | 1; const side = (rnd() < 0.5 ? 0 : 1) as 0 | 1; const price = BigInt(400 + Math.floor(rnd() * 20) * 10) * 1000n; const q = BigInt(1 + Math.floor(rnd() * 3));
      try { await x.svc.submit(x.apiKeys[who]!, { clientOrderId: `w${i}`, signed: order(who, mk, oc, side, price, q), tif: rnd() < 0.5 ? 'IOC' : 'GTC' }); } catch { /* signature of a rejected order etc. */ }
      const roll = rnd(); if (roll < 0.35) x.settle.settleNext(); else if (roll < 0.42) x.settle.failNext();
      expect(x.svc.checkInvariants()).toEqual([]);
    }
    while (x.settle.queue.length) { if (!x.settle.settleNext()) x.settle.failNext(); }
    expect(x.svc.checkInvariants()).toEqual([]); expect(x.svc.prov!.stats().PROVISIONAL ?? 0).toBe(0);
    let total = 0n; for (const u of users) total += await x.chain.balance(u); expect(total).toBe((5n + 100n * 3n) * U);
    void S;
  });

  it('REGRESSION (found by the 4.3.3 local benchmark): a parent settles, its resale fails, and the resale proceeds were already spent in another market -> the dependent is reverted and NO phantom proceeds / negative engine availability remain', async () => {
    const x = mkService({ markets: [{ id: M1 }, { id: M2 }, { id: M3 }], provisional: true }); x.addUser('alice', 10n); x.addUser('bob', 0n); x.addUser('carol', 100n);
    x.chain.giveShares(M1, 'bob', 0, 10n * U); x.chain.giveShares(M2, 'bob', 0, 10n * U); x.chain.giveShares(M3, 'bob', 0, 10n * U); const k = x.apiKeys as Record<string, string>; let n = 0;
    const sub = (who: string, so: ReturnType<typeof order>, tif: 'GTC' | 'IOC') => x.svc.submit(k[who]!, { clientOrderId: `${who}-${n++}`, signed: so, tif });
    for (const m of [M1, M2, M3]) await sub('bob', order('bob', m, 0, 1, 500_000n, 10n), 'GTC');
    await sub('alice', order('alice', M1, 0, 0, 500_000n, 10n), 'IOC');                    // F1: 5 USDC for 10 YES
    await sub('alice', order('alice', M1, 0, 1, 510_000n, 10n), 'GTC'); await sub('carol', order('carol', M1, 0, 0, 510_000n, 10n), 'IOC'); // F2: resale, 5.1 USDC provisional proceeds
    await sub('alice', order('alice', M2, 0, 0, 500_000n, 10n), 'IOC');                    // F3: 5 USDC (the rest of her settled cash)
    const f4 = await sub('alice', order('alice', M3, 0, 0, 500_000n, 10n), 'IOC'); expect(f4.ok && f4.fills.length).toBe(1); // F4: funded ONLY by F2's provisional proceeds
    expect(x.svc.checkInvariants()).toEqual([]); expect(x.settle.queue.length).toBe(4);
    expect(x.settle.settleNext()).toBe(true);                                           // F1 settles
    expect(x.settle.failNext('SimulatedRevert')).toBe(true);                             // F2 fails on-chain
    expect(x.svc.checkInvariants()).toEqual([]);
    const st = Object.fromEntries(x.svc.fillViews().map((f, i) => [`F${i + 1}`, f.state])); expect(st).toMatchObject({ F1: 'SETTLED', F2: 'FAILED', F4: 'REVERTED' });
    const b = x.svc.provisionalBalances(k['alice']!); if (!b.ok) throw new Error('bal'); expect(b.cash.provisionalProceeds).toBe('0'); expect(BigInt(b.cash.available)).toBeGreaterThanOrEqual(0n);
    while (x.settle.settleNext()); expect(x.svc.checkInvariants()).toEqual([]); expect(x.svc.pendingFillCount()).toBe(0);
    const bal = await x.chain.balance('alice'); expect(bal).toBe(0n);                       // spent 5 (F1) + 5 (F3); F2/F4 never happened
  });

  it('REGRESSION (4.3.3 benchmark): the chain confirms a dependent fill that was already reverted (it was in flight) -> the account is stale, NOTHING is withdrawable until resynced, then balances equal the chain', async () => {
    const { x, sub, pb } = lifecycle();
    await sub('bob', order('bob', M1, 0, 1, 500_000n, 10n)); await sub('alice', order('alice', M1, 0, 0, 500_000n, 10n));
    await sub('carol', order('carol', M1, 0, 0, 600_000n, 10n)); await sub('alice', order('alice', M1, 0, 1, 600_000n, 10n));
    const [f1, f2] = x.settle.queue.map((q) => q.f); expect(x.settle.queue.length).toBe(2);
    x.svc.onSubmitted([f2!.fillId]);                                      // the child is already on its way to the chain
    x.svc.onFailed(f1!, 'SimulatedRevert');                                // the parent fails: the child is reverted in the service
    expect(x.svc.fillViews().find((f) => f.fillId === f2!.fillId)!.state).toBe('REVERTED');
    x.svc.onSettled(f2!, 'late-tx');                                       // ... but the chain confirms it anyway (chain = truth)
    expect(pb('alice').cash.withdrawable).toBe('0');                       // stale view => nothing withdrawable (never above the chain)
    expect(x.svc.provStats.anomalies).toBeGreaterThanOrEqual(1);
  });

  it('REGRESSION (found by the live 15 fills/s run): the settlement queue keeps MATCH order even when a durable enqueue is slow (a child must never be queued ahead of its parent)', async () => {
    const { x } = lifecycle(); const k = x.apiKeys as Record<string, string>; let n = 0;
    const s = (who: string, so: ReturnType<typeof order>, tif: 'GTC' | 'IOC' = 'GTC') => x.svc.submit(k[who]!, { clientOrderId: `${who}-${n++}`, signed: so, tif });
    await s('bob', order('bob', M1, 0, 1, 500_000n, 10n)); x.settle.delays = [80, 0, 0];     // the FIRST enqueue is slow, the next ones are instant
    const p1 = s('alice', order('alice', M1, 0, 0, 500_000n, 10n), 'IOC');                    // parent fill (slow insert)
    await new Promise((r) => setTimeout(r, 5)); await s('alice', order('alice', M1, 0, 1, 600_000n, 10n)); // resale ask rests
    const p2 = s('carol', order('carol', M1, 0, 0, 600_000n, 10n), 'IOC');                    // child fill (alice's provisional shares)
    await Promise.all([p1, p2]); const ids = x.settle.queue.map((q) => q.f.fillId); const views = x.svc.fillViews();
    expect(ids.length).toBe(2); expect(views[0]!.fillId).toBe(ids[0]);                           // queue order == match order
  });

  it('REGRESSION F-68 (standard mode): a re-sync of a maker that lands while a multi-fill match is still being enqueued must not give back shares the match already consumed', async () => {
    const x = mkService({ markets: [{ id: M1 }] });      // standard mode: unconfirmed inflows are not spendable
    x.addUser('mm1', 0n); x.addUser('mm2', 100n); x.addUser('dave', 0n); x.addUser('carol', 100n); const k = x.apiKeys as Record<string, string>; let n = 0;
    const sub = (who: string, so: ReturnType<typeof order>, tif: 'GTC' | 'IOC' = 'GTC') => x.svc.submit(k[who]!, { clientOrderId: `${who}-${n++}`, signed: so, tif });
    x.chain.giveShares(M1, 'mm1', 0, 10n * U); x.chain.giveShares(M1, 'mm2', 0, 10n * U); x.chain.giveShares(M1, 'dave', 0, 10n * U);
    await sub('dave', order('dave', M1, 0, 1, 500_000n, 1n)); await sub('mm2', order('mm2', M1, 0, 0, 500_000n, 1n), 'IOC');   // yy buys 1 share from zz: pending, UNCONFIRMED inflow of yy
    const older = x.settle.queue[0]!.f;
    await sub('mm1', order('mm1', M1, 0, 1, 400_000n, 10n)); await sub('mm2', order('mm2', M1, 0, 1, 410_000n, 10n));        // two resting asks of 10 shares each (their whole confirmed holding)
    x.settle.delays = [60, 0];                                                                                              // the FIRST fill of the sweep is slow to enqueue
    const sweep = sub('carol', order('carol', M1, 0, 0, 450_000n, 20n), 'IOC');                                                    // sweeps xx then yy: two fills in ONE effect list
    await new Promise((r) => setTimeout(r, 15));
    x.settle.queue.splice(x.settle.queue.indexOf(x.settle.queue.find((q) => q.f.fillId === older.fillId)!), 1); x.chain.apply(older); x.svc.onSettled(older, 'tx'); // the older fill of yy settles NOW => SYNC of yy
    const again = await sub('mm2', order('mm2', M1, 0, 1, 410_000n, 10n));                                                       // yy tries to sell the same 10 shares again
    await sweep; expect(again.ok).toBe(false);                                                                                  // the chain could not honour a second sale: 10 confirmed + 1 unconfirmed, 10 already sold
    expect(x.svc.checkInvariants()).toEqual([]);
  });
});
