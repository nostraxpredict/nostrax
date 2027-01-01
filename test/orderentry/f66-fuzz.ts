// Phase 4.4 WP5: deterministic model-based fuzz of the REAL OrderEntryService (provisional mode) against a STRICT chain mirror.
// After every operation it checks the service invariants; at the end it drains and checks that the chain was never asked to do something unbacked.
import { mkService, order, hashOf, cancelSig, U, M1, M2, mid } from './helpers.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Fill } from '../../src/clob/engine.js';

export type Op =
  | {
      k: 'submit';
      who: string;
      mkt: number;
      outcome: 0 | 1;
      side: 0 | 1;
      price: number;
      qty: number;
      tif: 'IOC' | 'GTC';
    }
  | { k: 'cancel'; who: string; idx: number }
  | { k: 'settle'; n: number; fail: number[] } // submit up to n ready fills as one batch; `fail` = indexes (within the batch) that the chain refuses (injected fault)
  | { k: 'wdreq'; who: string; frac: number } // ask the service to lock a withdrawal (granted only out of settled idle cash)
  | { k: 'wdexec'; idx: number } // the chain executes the oldest/idx-th granted withdrawal
  | { k: 'wdcancel'; idx: number }
  | { k: 'resync'; who: string }
  | { k: 'crash'; loseEnq: boolean }; // kill the service process and restart it from the journals + durable tables + chain (loseEnq: the last fills were journaled but never inserted durably)
export interface Result {
  violations: string[];
  overdrafts: string[];
  ops: Op[];
  steps: number;
  cov: {
    crashes: number;
    repaired: number;
    quarantined: number;
    digestMismatches: number;
    fills: number;
    settled: number;
    failed: number;
    reverted: number;
    cascaded: number;
    maxDepth: number;
    wdGranted: number;
    wdExecuted: number;
    wdRefused: number;
    anomalies: number;
    /** resting orders over all crashes: in the book before, kept, taken out for lack of confirmed money */
    ordersBefore: number;
    ordersKept: number;
    ordersUnfunded: number;
  };
}
const NAMES = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export interface Profile {
  users: number;
  mkts: number;
  cash: bigint;
  shares: bigint;
  settleP: number;
  crashP?: number;
}
export const WIDE: Profile = { users: 6, mkts: 3, cash: 40n, shares: 8n, settleP: 0.23 };
export const WIDE_CRASH: Profile = { ...WIDE, crashP: 0.03 };
/** few accounts, little cash, rare settlement: provisional chains get deep and failures cascade */
export const DEEP: Profile = { users: 3, mkts: 2, cash: 6n, shares: 2n, settleP: 0.1 };
export const DEEP_CRASH: Profile = { ...DEEP, crashP: 0.04 };
export function genOps(seed: number, steps: number, faultRate: number, prof: Profile = WIDE): Op[] {
  const r = rng(seed);
  const ops: Op[] = [];
  const names = NAMES.slice(0, prof.users);
  const pick = <T>(a: T[]) => a[Math.floor(r() * a.length)]!;
  for (let i = 0; i < steps; i++) {
    const x = r();
    if (prof.crashP && r() < prof.crashP) {
      ops.push({ k: 'crash', loseEnq: r() < 0.4 });
      continue;
    }
    if (x < 0.62)
      ops.push({
        k: 'submit',
        who: pick(names),
        mkt: Math.floor(r() * prof.mkts),
        outcome: r() < 0.5 ? 0 : 1,
        side: r() < 0.5 ? 0 : 1,
        price: 300_000 + 50_000 * Math.floor(r() * 9),
        qty: 1 + Math.floor(r() * 6),
        tif: r() < 0.5 ? 'IOC' : 'GTC',
      });
    else if (x < 0.7) ops.push({ k: 'cancel', who: pick(names), idx: Math.floor(r() * 50) });
    else if (x < 0.7 + prof.settleP) {
      const n = 1 + Math.floor(r() * 4);
      const fail: number[] = [];
      for (let j = 0; j < n; j++) if (r() < faultRate) fail.push(j);
      ops.push({ k: 'settle', n, fail });
    } else if (x < 0.7 + prof.settleP + 0.025) ops.push({ k: 'wdreq', who: pick(names), frac: r() });
    else if (x < 0.7 + prof.settleP + 0.045)
      ops.push({ k: r() < 0.7 ? 'wdexec' : 'wdcancel', idx: Math.floor(r() * 4) } as Op);
    else ops.push({ k: 'resync', who: pick(names) });
  }
  return ops;
}
export async function run(ops: Op[], opts: { stopAtFirst?: boolean } = {}): Promise<Result> {
  const mids = [M1, M2, mid('3')];
  const x = mkService({ markets: mids.map((id) => ({ id })), provisional: true });
  for (const n of NAMES) {
    x.addUser(n, 0n);
  }
  // keys exist only for these names in helpers.keys: map our names to helper users
  return runWith(x, ops, mids, opts);
}
const USERS = ['alice', 'bob', 'carol', 'dave', 'mm1', 'mm2'];
async function runWith(
  x: ReturnType<typeof mkService>,
  ops: Op[],
  mids: string[],
  opts: { stopAtFirst?: boolean },
): Promise<Result> {
  void x;
  return { violations: [], overdrafts: [], ops, steps: 0, cov: {} as never }; // superseded by runScenario
}
export async function runScenario(
  ops: Op[],
  /** dropAll: the behaviour before D-108, all resting orders are taken out at a restart */
  opts: { stopAtFirst?: boolean; prof?: Profile; trace?: (s: string) => void; dropAll?: boolean } = {},
): Promise<Result> {
  const prof = opts.prof ?? WIDE;
  const mids = [M1, M2, mid('3')].slice(0, prof.mkts);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f66j-'));
  const locksMem = new Map<string, { accountId: string; id: string; amount: bigint; untilMs: number }>();
  const locks = {
    put: async (accountId: string, id: string, amount: bigint, untilMs: number) => {
      locksMem.set(id, { accountId, id, amount, untilMs });
    },
    del: async (id: string) => {
      locksMem.delete(id);
    },
    all: async () => [...locksMem.values()],
  };
  let x = mkService({ markets: mids.map((id) => ({ id })), provisional: true, journalDir: dir, locks });
  const shared = { clock: x.clock, chain: x.chain, settle: x.settle };
  const map = (n: string) => USERS[NAMES.indexOf(n)]!;
  for (const u of USERS.slice(0, prof.users)) {
    x.addUser(u, 0n);
    x.chain.fund(u, prof.cash * U);
    for (const m of mids) {
      x.chain.giveShares(m, u, 0, prof.shares * U);
      x.chain.giveShares(m, u, 1, prof.shares * U);
    }
  }
  const digestMismatch: string[] = [];
  const kept = { before: 0, after: 0, unfunded: 0 };
  /** the books as they stand: every order with its rest, in the order in which it would trade */
  const books = (v: typeof x) =>
    new Map(
      mids.map((m) => {
        const e = v.svc.markets.get(m)!.eng;
        return [m, [...e.bids, ...e.asks].map((r) => ({ id: `${r.hash}:${r.rem}`, maker: r.signed.order.maker }))];
      }),
    );
  let crashes = 0,
    repaired = 0,
    quarantinedTotal = 0;
  const k = x.apiKeys as Record<string, string>;
  let n = 0;
  const myOrders: { who: string; mkt: string; hash: string }[] = [];
  const violations: string[] = [];
  const overdrafts: string[] = [];
  let steps = 0;
  const wds: { who: string; id: string; amt: bigint }[] = [];
  const wd = { granted: 0, executed: 0, refused: 0 };
  const strictApply = (f: Fill): boolean => {
    // chain mirror that REFUSES an unbacked fill (the real contract does)
    const a = f.a.order.maker,
      b = f.b.order.maker,
      mk = f.a.order.marketId;
    const keys: string[] = [`b|${a}`, `b|${b}`, ...[0, 1].flatMap((o) => [`s|${mk}|${a}|${o}`, `s|${mk}|${b}|${o}`])];
    const snap = new Map<string, bigint>();
    const get = (kk: string) =>
      kk[0] === 'b'
        ? (x.chain.bal.get(kk.slice(2)) ?? 0n)
        : (x.chain.sh.get(kk.slice(2).replace(/\|(?=[^|]*\|[01]$)/, '|')) ?? 0n);
    for (const kk of keys)
      snap.set(kk, kk[0] === 'b' ? (x.chain.bal.get(kk.slice(2)) ?? 0n) : (x.chain.sh.get(kk.slice(2)) ?? 0n));
    x.chain.apply(f);
    let bad = false;
    for (const kk of keys) {
      const v = kk[0] === 'b' ? (x.chain.bal.get(kk.slice(2)) ?? 0n) : (x.chain.sh.get(kk.slice(2)) ?? 0n);
      if (v < 0n) bad = true;
    }
    if (bad) {
      for (const [kk, v] of snap) {
        if (kk[0] === 'b') x.chain.bal.set(kk.slice(2), v);
        else x.chain.sh.set(kk.slice(2), v);
      }
    }
    void get;
    return !bad;
  };
  const snap = (t: string) => {
    if (!opts.trace) return;
    const sv = x.svc as any;
    opts.trace('-- ' + t);
    for (const u of USERS.slice(0, prof.users)) {
      const L = sv.ledgers.get(u);
      let al = 0n;
      for (const v of L.alloc.values()) al += v;
      opts.trace(
        `   ${u}: chain=${x.chain.bal.get(u)} conf=${L.confirmedCash} alloc=${[...L.alloc].map(([m, v]: any) => m.slice(0, 2) + ':' + v).join(',')} (sum ${al}) locks=${[...L.wd.values()].map((w: any) => w.amount).join(',')} provOut=${[...L.provOut].map(([m, v]: any) => m.slice(0, 2) + ':' + v)} provIn=${[...L.provIn].map(([m, v]: any) => m.slice(0, 2) + ':' + v)} pend=${[...L.pend].map(([i, p]: any) => i.slice(0, 3) + ':' + p.d.cash)}`,
      );
    }
  };
  const check = (where: string) => {
    const v = x.svc.checkInvariants();
    if (v.length) violations.push(`${where}: ${v.slice(0, 3).join(' | ')}`);
  };
  for (const op of ops) {
    steps++;
    try {
      if (op.k === 'submit') {
        const who = map(op.who),
          m = mids[op.mkt]!;
        const so = order(who, m, op.outcome, op.side, BigInt(op.price), BigInt(op.qty));
        const r = await x.svc.submit(k[who]!, { clientOrderId: `c${n++}`, signed: so, tif: op.tif });
        if (r.ok) myOrders.push({ who, mkt: m, hash: hashOf(who, so) });
      } else if (op.k === 'cancel') {
        const o = myOrders[op.idx % Math.max(1, myOrders.length)];
        if (o) await x.svc.cancel(k[o.who]!, { marketId: o.mkt, hash: o.hash, sig: cancelSig(o.who, o.hash) });
      } else if (op.k === 'settle') {
        const batch: { f: Fill; m: string }[] = [];
        const inB = new Set<string>();
        for (let i = 0; i < x.settle.queue.length && batch.length < op.n; i++) {
          const q = x.settle.queue[i]!;
          if (x.svc.provReady(q.f.fillId, inB)) {
            batch.push(q);
            inB.add(q.f.fillId);
          }
        }
        for (const q of batch) x.settle.queue.splice(x.settle.queue.indexOf(q), 1);
        if (batch.length) {
          x.svc.onSubmitted(batch.map((q) => q.f.fillId));
          const bad = new Set(op.fail.filter((i) => i < batch.length));
          if (bad.size) {
            // the chain refuses the offending fill(s); the dispatcher bisects: the offending fill FAILS, the others in the batch are re-queued unless they depend on it
            for (let i = 0; i < batch.length; i++) {
              const q = batch[i]!;
              if (bad.has(i)) x.svc.onFailed(q.f, 'InjectedRefusal');
            }
            for (let i = 0; i < batch.length; i++) {
              const q = batch[i]!;
              if (bad.has(i)) continue;
              const st = x.svc.fillViews().find((v) => v.fillId === q.f.fillId)?.state;
              if (st === 'PENDING_SETTLEMENT' || st === 'PROVISIONAL') {
                x.settle.queue.unshift(q);
              }
            }
          } else
            for (const q of batch) {
              if (strictApply(q.f)) x.svc.onSettled(q.f, 'tx');
              else {
                overdrafts.push(
                  `chain refused unbacked fill ${q.f.fillId.slice(0, 8)} (${q.f.kind}) after step ${steps}`,
                );
                x.svc.onFailed(q.f, 'InsufficientBalance');
              }
            }
        }
      } else if (op.k === 'wdreq') {
        const who = map(op.who);
        const w = x.svc.withdrawableCash(k[who]!);
        if (w.ok) {
          const amt = (BigInt(w.amount) * BigInt(Math.floor(op.frac * 1000))) / 1000n;
          if (amt > 0n) {
            const r = await x.svc.requestWithdrawal(k[who]!, amt);
            if (r.ok) {
              wds.push({ who, id: r.id, amt });
              wd.granted++;
            } else wd.refused++;
          }
        }
      } else if (op.k === 'wdexec') {
        const i = op.idx % Math.max(1, wds.length);
        const w = wds[i];
        if (w) {
          wds.splice(i, 1);
          const have = x.chain.bal.get(w.who) ?? 0n;
          if (w.amt > have)
            violations.push(`step ${steps}: granted withdrawal ${w.amt} exceeds the chain balance ${have}`);
          else {
            x.chain.bal.set(w.who, have - w.amt);
            x.svc.completeWithdrawal(w.who, w.id, true);
            wd.executed++;
          }
        }
      } else if (op.k === 'wdcancel') {
        const i = op.idx % Math.max(1, wds.length);
        const w = wds[i];
        if (w) {
          wds.splice(i, 1);
          x.svc.completeWithdrawal(w.who, w.id, false);
        }
      } else if (op.k === 'resync') {
        const a = map(op.who);
        await x.svc.syncAccount(a);
      } else if (op.k === 'crash') {
        if (op.loseEnq) {
          const q = x.settle.queue.slice(-2);
          for (const e of q) {
            x.settle.queue.splice(x.settle.queue.indexOf(e), 1);
            x.settle.durable.delete(e.f.fillId);
          } /* these fills were journaled but never inserted durably */
        }
        for (const u of USERS.slice(0, prof.users)) {
          const a = (x.svc as unknown as { accts: Map<string, { accountId: string; maker: string }> }).accts.get(u);
          if (a && !x.svc.hasPending(a.maker)) await x.svc.syncAccount(u);
        }
        /* idle accounts are synced lazily; recovery syncs them all */
        const before = x.svc.stateDigest(),
          beforeRaw = x.svc.stateDigest(true);
        crashes++;
        // in two of three crashes a saved state exists, sometimes an older one: the result must be the same as with the whole journal
        if (crashes % 3 !== 0) x.svc.checkpoint(crashes % 2 ? 1 : 40);
        const old = books(x),
          busy = new Set(USERS.filter((u) => x.svc.hasPending(u)));
        // 'kill -9': the old process is dropped; the journals (files), the durable settlement table + queue, the lock table and the chain survive
        const y = mkService({
          markets: mids.map((id) => ({ id })),
          provisional: true,
          journalDir: dir,
          locks,
          shared,
          ...(opts.dropAll ? { dropOnRestart: () => true } : {}),
        });
        for (const u of USERS.slice(0, prof.users)) y.addUser(u, 0n);
        const rr = await y.svc.recover();
        repaired += rr.repaired;
        quarantinedTotal += rr.quarantined;
        const now = books(y);
        for (const m of mids) {
          const a = old.get(m)!,
            b = now.get(m)!,
            left = new Set(b.map((o) => o.id));
          kept.before += a.length;
          kept.after += b.length;
          // same orders, same rest, same place in the queue; nothing new
          if (JSON.stringify(a.filter((o) => left.has(o.id))) !== JSON.stringify(b))
            violations.push(`step ${steps}: the book of ${m.slice(0, 4)} changed over the restart`);
          for (const o of a)
            if (!left.has(o.id) && !busy.has(o.maker) && !opts.dropAll)
              violations.push(`step ${steps}: order ${o.id.slice(0, 8)} of ${o.maker} lost without a reason`);
        }
        kept.unfunded += rr.unfundedOrders;
        // what is kept is covered by confirmed cash, after withdrawals and everything unfinished trades will still take
        for (const u of USERS.slice(0, prof.users)) {
          const L = (y.svc as any).ledgers.get(u);
          let need = 0n;
          for (const w of L.wd.values()) need += w.amount;
          for (const p of L.pend.values()) if (p.d.cash < 0n) need -= p.d.cash;
          let held = 0n;
          for (const m of mids) {
            const e = y.svc.markets.get(m)!.eng;
            for (const o of e.openOrders(u)) held += e.held(o.hash)!.cash;
          }
          if (held > 0n && held + need > L.confirmedCash)
            violations.push(
              `step ${steps}: orders of ${u} hold ${held}, owed ${need}, confirmed only ${L.confirmedCash}`,
            );
        }
        x = y;
        const after = x.svc.stateDigest();
        if (before !== after) {
          const A = JSON.parse(beforeRaw) as { accts: unknown[][]; live: string[] },
            B = JSON.parse(x.svc.stateDigest(true)) as typeof A;
          const diffs: string[] = [];
          if (JSON.stringify(A.live) !== JSON.stringify(B.live))
            diffs.push(`live fills ${A.live.length} -> ${B.live.length}`);
          for (let i = 0; i < A.accts.length; i++)
            if (JSON.stringify(A.accts[i]) !== JSON.stringify(B.accts[i]))
              diffs.push(`${JSON.stringify(A.accts[i]).slice(0, 220)} => ${JSON.stringify(B.accts[i]).slice(0, 220)}`);
          digestMismatch.push(
            `step ${steps}: state digest differs after crash recovery (loseEnq=${op.loseEnq}): ${diffs.join(' ## ').slice(0, 600)}`,
          );
        }
      }
    } catch (e) {
      violations.push(`step ${steps} threw ${(e as Error).message.slice(0, 100)}`);
    }
    snap(`after step ${steps} ${op.k}`);
    check(`after step ${steps} ${op.k}`);
    if (opts.stopAtFirst && (violations.length || overdrafts.length)) break;
  }
  // drain: settle everything that is ready, in order
  for (let g = 0; g < 500 && x.settle.queue.length; g++) {
    const i = x.settle.queue.findIndex((q) => x.svc.provReady(q.f.fillId, new Set()));
    if (i < 0) break;
    const q = x.settle.queue.splice(i, 1)[0]!;
    x.svc.onSubmitted([q.f.fillId]);
    if (strictApply(q.f)) x.svc.onSettled(q.f, 'tx');
    else {
      overdrafts.push(`drain: chain refused unbacked fill ${q.f.fillId.slice(0, 8)}`);
      x.svc.onFailed(q.f, 'InsufficientBalance');
    }
    snap(
      'drain settled ' + q.f.fillId.slice(0, 3) + ' ' + q.f.kind + ' ' + q.f.a.order.maker + '/' + q.f.b.order.maker,
    );
    check('drain');
  }
  for (const u of USERS.slice(0, prof.users)) {
    await x.svc.syncAccount(u);
  }
  check('final resync');
  const fv = x.svc.fillViews();
  const ps = x.svc.provStats;
  const cnt = (s: string) => fv.filter((v) => v.state === s).length;
  for (const d of digestMismatch) violations.push(d);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* temp */
  }
  return {
    violations,
    overdrafts,
    ops,
    steps,
    cov: {
      crashes,
      repaired,
      quarantined: quarantinedTotal,
      digestMismatches: digestMismatch.length,
      fills: fv.length,
      settled: cnt('SETTLED'),
      failed: cnt('FAILED'),
      reverted: cnt('REVERTED'),
      cascaded: ps.cascaded,
      maxDepth: ps.maxDepth,
      wdGranted: wd.granted,
      wdExecuted: wd.executed,
      wdRefused: wd.refused,
      anomalies: ps.anomalies,
      ordersBefore: kept.before,
      ordersKept: kept.after,
      ordersUnfunded: kept.unfunded,
    },
  };
}
export async function shrink(ops: Op[], bad: (r: Result) => boolean, prof?: Profile): Promise<Op[]> {
  let cur = ops;
  let chunk = Math.max(1, cur.length >> 1);
  while (chunk >= 1) {
    let changed = false;
    for (let i = 0; i < cur.length;) {
      const cand = [...cur.slice(0, i), ...cur.slice(i + chunk)];
      if (cand.length && bad(await runScenario(cand, { stopAtFirst: true, ...(prof ? { prof } : {}) }))) {
        cur = cand;
        changed = true;
      } else i += chunk;
    }
    if (!changed) chunk = chunk >> 1;
  }
  return cur;
}
