// Moving dollars between wallet and trading balance: the real order service with a strict mirror of the contract's withdrawal rules (30 s wait, pays min(announced, balance)).
import { describe, it, expect } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import { createHash } from 'node:crypto';
import { Funds, type FundsChain, type Move } from '../../src/beta/funds.js';
import { units } from '../../src/beta/http.js';
import { mkService, order, keys, M1, U } from '../orderentry/helpers.js';
type T = ReturnType<typeof mkService>;
type Mem = Map<string, { accountId: string; id: string; amount: bigint; untilMs: number }>;
const locksOf = (m: Mem) => ({
  put: async (accountId: string, id: string, amount: bigint, untilMs: number) => {
    m.set(id, { accountId, id, amount, untilMs });
  },
  del: async (id: string) => {
    m.delete(id);
  },
  all: async () => [...m.values()],
});
class World implements FundsChain {
  wallet = new Map<string, bigint>();
  req = new Map<string, { amount: bigint; readyS: number }>();
  n = 0;
  /** what happens to the next transaction */
  next: 'ok' | 'failed' | 'lost' | 'late' = 'ok';
  during: (() => Promise<void>) | null = null;
  pending: (() => void) | null = null;
  noPrepare = false;
  constructor(readonly t: T) {}
  async walletBalance(a: string) {
    return this.wallet.get(a) ?? 0n;
  }
  async request(a: string) {
    return this.req.get(a) ?? null;
  }
  async prepare(a: string, move: Move, amount: bigint) {
    if (this.noPrepare) throw new Error('no connection');
    const hash = createHash('sha256').update(`${++this.n}`).digest(),
      bal = this.t.chain.bal,
      validUntilMs = this.t.clock.t + 90_000;
    const run = () => {
      const b = bal.get(a) ?? 0n,
        w = this.wallet.get(a) ?? 0n;
      if (move === 'DEPOSIT') {
        if (w < amount) throw new Error('over');
        this.wallet.set(a, w - amount);
        bal.set(a, b + amount);
      } else if (move === 'WITHDRAW') this.req.set(a, { amount, readyS: this.t.clock.s + 30 });
      else if (move === 'CANCEL') this.req.delete(a);
      else {
        const r = this.req.get(a)!;
        if (this.t.clock.s < r.readyS) throw new Error('timelock');
        const pay = b < r.amount ? b : r.amount;
        this.req.delete(a);
        bal.set(a, b - pay);
        this.wallet.set(a, w + pay);
      }
    };
    return {
      hash,
      validUntilMs,
      send: async (_sig: Buffer) => {
        const how = this.next;
        this.next = 'ok';
        if (how === 'failed') return 'failed' as const;
        if (how === 'lost') throw new Error('no answer');
        if (how === 'late') {
          this.pending = run;
          throw new Error('no answer');
        }
        run();
        await this.during?.();
        return 'ok' as const;
      },
    };
  }
}
async function setup(balance = 100n, wallet = 0n) {
  const mem: Mem = new Map(),
    t = mkService({ provisional: true, locks: locksOf(mem) }),
    kp = Keypair.random(),
    a = {
      userId: 1,
      username: 'alice',
      address: kp.publicKey(),
      tradingKey: keys['alice']!.publicKey,
      funded: true,
      ready: true,
    },
    K = 'key-u1-0123456789';
  t.svc.registerAccount({ accountId: 'u1', maker: a.address, tradingKey: a.tradingKey, apiKey: K });
  t.chain.fund(a.address, balance * U);
  await t.svc.syncAccount('u1');
  const w = new World(t);
  w.wallet.set(a.address, wallet * U);
  const mk = (x: T) =>
    new Funds({ svc: x.svc, chain: w, apiKey: (id) => (id === 'u1' ? K : undefined), now: t.clock.now, retryMs: 1 });
  const f = mk(t);
  const go = async (move: Move, amount = 0n, by = f) => {
    const s = await by.start(a, move, amount);
    return by.sign(a, s.id, hx(kp.sign(Buffer.from(s.hash, 'hex'))));
  };
  const free = () => {
    const r = t.svc.withdrawableCash(K);
    return r.ok ? BigInt(r.amount) : -1n;
  };
  const buy = (id: string, qty: bigint, tif: 'GTC' | 'IOC' = 'GTC') =>
    t.svc.submit(K, { clientOrderId: id, signed: order('alice', M1, 0, 0, 500000n, qty, { maker: a.address }), tif });
  const total = () => (t.chain.bal.get(a.address) ?? 0n) + (w.wallet.get(a.address) ?? 0n);
  return { t, w, a, kp, f, K, mem, mk, go, free, buy, total };
}
const hx = (b: Uint8Array) => Buffer.from(b).toString('hex');
const code = async (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e) => (e as { code?: string }).code ?? (e as Error).message,
  );
describe('adding money', () => {
  it('moves a part or all of the wallet and it can be traded at once', async () => {
    const x = await setup(10n, 1000n);
    await x.go('DEPOSIT', 400n * U);
    expect(x.free()).toBe(410n * U);
    await x.go('DEPOSIT', 600n * U);
    expect(x.free()).toBe(1010n * U);
    expect((await x.f.state(x.a)).wallet).toBe(0n);
    expect((await x.buy('b1', 2000n)).ok).toBe(true);
    expect(x.t.svc.checkInvariants()).toEqual([]);
  });
  it('refuses more than the wallet holds, nothing, and less than a cent', async () => {
    const x = await setup(10n, 5n);
    expect(await code(x.go('DEPOSIT', 6n * U))).toBe('NOT_ENOUGH');
    expect(await code(x.go('DEPOSIT', 0n))).toBe('BAD_AMOUNT');
    expect(await code(x.go('DEPOSIT', 99_999n))).toBe('BAD_AMOUNT');
    expect(x.free()).toBe(10n * U);
  });
  it('an order that is open keeps its money', async () => {
    const x = await setup(100n, 50n);
    expect((await x.buy('b1', 160n)).ok).toBe(true);
    await x.go('DEPOSIT', 50n * U);
    expect(x.free()).toBe(70n * U);
    const o = x.t.svc.openOrders(x.K);
    expect(o.ok && o.orders.length).toBe(1);
  });
  it('the network refuses it: nothing changes', async () => {
    const x = await setup(10n, 5n);
    x.w.next = 'failed';
    expect(await code(x.go('DEPOSIT', 5n * U))).toBe('FAILED');
    expect(x.free()).toBe(10n * U);
    await x.go('DEPOSIT', 5n * U);
    expect(x.free()).toBe(15n * U);
  });
  it('no answer, but it arrived: the balance is read again later', async () => {
    const x = await setup(10n, 5n);
    x.w.next = 'late';
    await expect(x.go('DEPOSIT', 5n * U)).rejects.toThrow('no answer');
    expect(await code(x.go('DEPOSIT', 5n * U))).toBe('BUSY');
    x.w.pending!();
    x.t.clock.adv(110_000);
    await x.f.state(x.a);
    await new Promise((r) => setTimeout(r, 20));
    expect(x.free()).toBe(15n * U);
  });
});
describe('withdrawing money', () => {
  it('announce, wait 30 s, pay out; the money arrives in the wallet and is gone here', async () => {
    const x = await setup();
    const r = await x.go('WITHDRAW', 60n * U);
    expect(r.request!.readyS).toBe(x.t.clock.s + 30);
    expect(x.free()).toBe(40n * U);
    expect(await code(x.go('FINISH'))).toBe('TOO_EARLY');
    x.t.clock.adv(32_000);
    await x.go('FINISH');
    expect(x.free()).toBe(40n * U);
    expect(x.w.wallet.get(x.a.address)).toBe(60n * U);
    expect(x.mem.size).toBe(0);
    expect(x.total()).toBe(100n * U);
    expect(x.t.svc.checkInvariants()).toEqual([]);
  });
  it('money on its way out buys nothing', async () => {
    const x = await setup();
    await x.go('WITHDRAW', 90n * U);
    expect((await x.buy('b1', 40n)).ok).toBe(false);
    expect((await x.buy('b2', 18n)).ok).toBe(true);
  });
  it('never more than is free: open orders keep theirs, and stay open through the payout', async () => {
    const x = await setup();
    expect((await x.buy('b1', 100n)).ok).toBe(true);
    expect(await code(x.go('WITHDRAW', 51n * U))).toBe('NOT_ENOUGH');
    await x.go('WITHDRAW', 50n * U);
    x.t.clock.adv(32_000);
    await x.go('FINISH');
    expect(x.free()).toBe(0n);
    const o = x.t.svc.openOrders(x.K);
    expect(o.ok && o.orders.length).toBe(1);
    expect(x.t.svc.checkInvariants()).toEqual([]);
  });
  it('two at the same moment: the second is refused', async () => {
    const x = await setup();
    const [p, q] = await Promise.allSettled([
      x.f.start(x.a, 'WITHDRAW', 100n * U),
      x.f.start(x.a, 'WITHDRAW', 100n * U),
    ]);
    expect([p.status, q.status].sort()).toEqual(['fulfilled', 'rejected']);
  });
  it('while the lock is being written to the database nobody else gets the money', async () => {
    const x = await setup();
    let open = () => {};
    const gate = new Promise<void>((r) => (open = r));
    (x.t.svc.c.locks as { put: unknown }).put = () => gate;
    const p = x.t.svc.requestWithdrawal(x.K, 90n * U);
    expect((await x.t.svc.requestWithdrawal(x.K, 90n * U)).ok).toBe(false);
    expect((await x.buy('b1', 40n)).ok).toBe(false);
    open();
    expect((await p).ok).toBe(true);
  });
  it('only one waiting withdrawal; cancel gives the money back to trading', async () => {
    const x = await setup();
    await x.go('WITHDRAW', 60n * U);
    expect(await code(x.go('WITHDRAW', 10n * U))).toBe('WITHDRAWAL_OPEN');
    await x.go('CANCEL');
    expect(x.free()).toBe(100n * U);
    expect(x.w.req.size).toBe(0);
    expect(await code(x.go('CANCEL'))).toBe('NO_WITHDRAWAL');
  });
  it('page closed before the signature: the money is free again', async () => {
    const x = await setup();
    await x.f.start(x.a, 'WITHDRAW', 60n * U);
    expect(x.free()).toBe(40n * U);
    await x.f.state(x.a);
    expect(x.free()).toBe(40n * U);
    x.t.clock.adv(110_000);
    expect((await x.f.state(x.a)).free).toBe(100n * U);
  });
  it('asked again without signing: only the new amount is locked', async () => {
    const x = await setup();
    await x.f.start(x.a, 'WITHDRAW', 60n * U);
    await x.f.start(x.a, 'WITHDRAW', 80n * U);
    expect(x.free()).toBe(20n * U);
  });
  it('page closed after the announcement: found again, also after its lock ran out', async () => {
    const x = await setup();
    await x.go('WITHDRAW', 60n * U);
    x.t.clock.adv(20 * 60_000);
    x.t.svc.tick();
    const s = await x.f.state(x.a);
    expect(s.request!.amount).toBe(60n * U);
    expect(s.free).toBe(100n * U);
    await x.go('FINISH');
    expect(x.free()).toBe(40n * U);
    expect(x.w.wallet.get(x.a.address)).toBe(60n * U);
  });
  it('lock ran out and the money was used: the payout is refused, cancel works', async () => {
    const x = await setup();
    await x.go('WITHDRAW', 60n * U);
    x.t.clock.adv(20 * 60_000);
    x.t.svc.tick();
    expect((await x.buy('b1', 160n)).ok).toBe(true);
    expect(await code(x.go('FINISH'))).toBe('NOT_ENOUGH');
    await x.go('CANCEL');
    expect(x.total()).toBe(100n * U);
  });
  it('payout refused by the network: still waiting, still locked, works the second time', async () => {
    const x = await setup();
    await x.go('WITHDRAW', 60n * U);
    x.t.clock.adv(32_000);
    x.w.next = 'failed';
    expect(await code(x.go('FINISH'))).toBe('FAILED');
    expect(x.free()).toBe(40n * U);
    await x.go('FINISH');
    expect(x.free()).toBe(40n * U);
    expect(x.total()).toBe(100n * U);
  });
  it('payout without an answer: locked until it is known; counted once if it happened, free if not', async () => {
    for (const how of ['late', 'lost'] as const) {
      const x = await setup();
      await x.go('WITHDRAW', 60n * U);
      x.t.clock.adv(32_000);
      x.w.next = how;
      await expect(x.go('FINISH')).rejects.toThrow('no answer');
      expect(x.free()).toBe(40n * U);
      expect(await code(x.go('FINISH'))).toBe('BUSY');
      x.w.pending?.();
      x.t.clock.adv(110_000);
      const s = await x.f.state(x.a);
      if (how === 'late') {
        expect(s.request).toBe(null);
        expect(s.free).toBe(40n * U);
      } else {
        expect(s.free).toBe(40n * U);
        await x.go('FINISH');
        expect(x.free()).toBe(40n * U);
      }
      expect(x.total()).toBe(100n * U);
      expect(x.t.svc.checkInvariants()).toEqual([]);
    }
  });
  it('the balance is read again exactly while the payout happens: not subtracted twice', async () => {
    const x = await setup();
    await x.go('WITHDRAW', 60n * U);
    x.t.clock.adv(32_000);
    x.w.during = async () => {
      await x.t.svc.syncAccount('u1');
    };
    await x.go('FINISH');
    expect(x.free()).toBe(40n * U);
  });
  it('restart between announcement and payout: the lock is there again and the payout works', async () => {
    const x = await setup();
    await x.go('WITHDRAW', 60n * U);
    const t2 = mkService({
      provisional: true,
      locks: locksOf(x.mem),
      shared: { clock: x.t.clock, chain: x.t.chain, settle: x.t.settle },
    });
    t2.svc.registerAccount({ accountId: 'u1', maker: x.a.address, tradingKey: x.a.tradingKey, apiKey: x.K });
    await t2.svc.recover();
    const r = t2.svc.withdrawableCash(x.K);
    expect(r.ok && r.amount).toBe(String(40n * U));
    x.t.clock.adv(32_000);
    await x.go('FINISH', 0n, x.mk(t2));
    const s = t2.svc.withdrawableCash(x.K);
    expect(s.ok && s.amount).toBe(String(40n * U));
    expect(x.mem.size).toBe(0);
  });
  it('no connection while preparing: nothing stays locked', async () => {
    const x = await setup();
    x.w.noPrepare = true;
    await expect(x.go('WITHDRAW', 60n * U)).rejects.toThrow('no connection');
    expect(x.free()).toBe(100n * U);
  });
});
describe('who may do it', () => {
  it('only the wallet of this account signs, each step once, and not too late', async () => {
    const x = await setup(10n, 50n);
    const s = await x.f.start(x.a, 'DEPOSIT', 50n * U),
      h = Buffer.from(s.hash, 'hex');
    expect(await code(x.f.sign(x.a, s.id, hx(Keypair.random().sign(h))))).toBe('BAD_SIGNATURE');
    expect(await code(x.f.sign(x.a, 'other', hx(x.kp.sign(h))))).toBe('EXPIRED');
    await x.f.sign(x.a, s.id, hx(x.kp.sign(h)));
    expect(await code(x.f.sign(x.a, s.id, hx(x.kp.sign(h))))).toBe('EXPIRED');
    expect(x.free()).toBe(60n * U);
    const l = await x.f.start(x.a, 'WITHDRAW', 5n * U);
    x.t.clock.adv(91_000);
    expect(await code(x.f.sign(x.a, l.id, hx(x.kp.sign(Buffer.from(l.hash, 'hex')))))).toBe('EXPIRED');
  });
  it('an account that is not set up is refused, and one account cannot spend our fees without end', async () => {
    const x = await setup();
    expect(await code(x.f.start({ ...x.a, userId: 2 }, 'DEPOSIT', U))).toBe('NOT_READY');
    for (let i = 0; i < 40; i++) await x.f.start(x.a, 'WITHDRAW', U);
    expect(await code(x.f.start(x.a, 'WITHDRAW', U))).toBe('TOO_MANY');
  });
  it('amounts are read exactly', () => {
    expect(units('25')).toBe(25n * U);
    expect(units('0.0000001')).toBe(1n);
    expect(units('25.5')).toBe(255_000_000n);
    for (const v of ['', '-1', '1e3', '1.00000001', ' 1', '1,5', 5, null, '0x10']) expect(units(v)).toBe(null);
  });
});
