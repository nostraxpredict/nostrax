/**
 * Phase 4.3 provisional-balance ledger (research prototype, isolated; NOT wired into OrderEntryService).
 *
 * Money states per user and asset (cash, or shares of (market, outcome)):
 *   settled      S  chain-confirmed balance (what the vault says, FINAL).
 *   pending      every not-yet-final fill applies a signed delta in execution order.
 *   provisional  sum of POSITIVE pending credits = value the user holds only off-chain.
 *   reserved     held back by the user's own open orders (supplied by the caller from the engine).
 *   available    S + sum(pending deltas) - reserved   -> what the user may trade with (includes provisional proceeds, bounded by the caps below)
 *   withdrawable max(0, S + sum(pending DEBITS) - reserved)   -> NEVER includes a provisional credit
 *
 * Dependencies: a fill F that debits user u beyond what u's settled balance (net of earlier pending debits) covers is FUNDED by u's earlier
 * non-final credits; F therefore depends on those fills (parents). depth(F) = 1 + max depth(parents). A fill funded entirely by settled balance has depth 0.
 * Caps (admission control): maxDepth bounds chains, maxExposure bounds the provisional credit one user may spend, maxPendingPerUser bounds queue length.
 * Irreversibility: a fill is irreversible exactly when the chain transaction that applies it (and every parent) is confirmed SUCCESS (Stellar ledger close = finality).
 * Reversal: a failed/rejected parent reverts the fill AND (atomically, because a fill has two sides) the other side, then recursively every dependent of either side.
 * Already-submitted batches are never edited: a revert only prevents further submission of unsubmitted dependents and resyncs balances.
 */
export type Asset = string; // 'cash' | `sh:${marketId}:${outcome}`
export interface Delta {
  user: string;
  asset: Asset;
  amount: bigint;
}
export interface FillRec {
  id: string;
  market: string;
  deltas: Delta[];
  seq: number;
}
export type FillState = 'PROVISIONAL' | 'SUBMITTED' | 'FINAL' | 'REVERTED';
export interface ProvCfg {
  maxDepth: number;
  maxExposure: bigint /* provisional CASH credit (base units) one user may spend */;
  maxPendingPerUser: number;
  /** max live dependents of ONE parent fill (bounds fan-out: depth alone does not) */
  maxChildren?: number;
}
export const DEFAULT_PROV: ProvCfg = {
  maxDepth: 4,
  maxExposure: 5_000_000_000n,
  maxPendingPerUser: 200,
  maxChildren: 6,
};

interface Node {
  rec: FillRec;
  state: FillState;
  depth: number;
  parents: Set<string>;
  children: Set<string>;
  fundedFromProvisional: Map<string, bigint>; /* user:asset -> amount funded by provisional credit */
}
export interface Balances {
  settled: bigint;
  pending: bigint;
  provisional: bigint;
  reserved: bigint;
  available: bigint;
  withdrawable: bigint;
}
export interface RevertReport {
  reverted: string[];
  users: string[];
  fills: number;
  usersCount: number;
  maxDepthReached: number;
}

export class ProvisionalLedger {
  private settled = new Map<string, bigint>(); // `${user}|${asset}` -> S
  private nodes = new Map<string, Node>();
  private pendingBy = new Map<string, string[]>(); // `${user}|${asset}` -> ordered non-final fill ids touching it
  private locked = new Map<string, bigint>(); // `${user}|${asset}` -> settled balance the user has asked to withdraw (timelocked): NOT usable as backing for any fill
  constructor(readonly cfg: ProvCfg = DEFAULT_PROV) {}

  private k = (u: string, a: Asset) => `${u}|${a}`;
  setSettled(user: string, asset: Asset, v: bigint) {
    this.settled.set(this.k(user, asset), v);
  }
  /** drops the settled balance entry of an asset that can never be used again (a finished, paid market) */
  forget(user: string, asset: Asset): void {
    this.settled.delete(this.k(user, asset));
  }
  settledOf(user: string, asset: Asset) {
    return this.settled.get(this.k(user, asset)) ?? 0n;
  }
  /** Phase 4.4: settled balance locked by a pending withdrawal request. It backs no fill (so a fill that needs it is a DEPENDENT of provisional credits and reverts with them) and is not available or withdrawable twice. */
  setLocked(user: string, asset: Asset, v: bigint) {
    if (v > 0n) this.locked.set(this.k(user, asset), v);
    else this.locked.delete(this.k(user, asset));
  }
  lockedOf(user: string, asset: Asset) {
    return this.locked.get(this.k(user, asset)) ?? 0n;
  }
  private live(id: string) {
    const n = this.nodes.get(id);
    return n && (n.state === 'PROVISIONAL' || n.state === 'SUBMITTED') ? n : undefined;
  }
  private pend(user: string, asset: Asset): Node[] {
    return (this.pendingBy.get(this.k(user, asset)) ?? []).map((i) => this.live(i)).filter((n): n is Node => !!n);
  }
  private delta(n: Node, user: string, asset: Asset) {
    let d = 0n;
    for (const x of n.rec.deltas) if (x.user === user && x.asset === asset) d += x.amount;
    return d;
  }

  balances(user: string, asset: Asset, reserved = 0n): Balances {
    const S = this.settledOf(user, asset);
    let pending = 0n,
      prov = 0n,
      debits = 0n;
    for (const n of this.pend(user, asset)) {
      const d = this.delta(n, user, asset);
      pending += d;
      if (d > 0n) prov += d;
      else debits += d;
    }
    const Lk = this.lockedOf(user, asset);
    const available = S - Lk + pending - reserved;
    const w = S - Lk + debits - reserved;
    return { settled: S, pending, provisional: prov, reserved, available, withdrawable: w > 0n ? w : 0n };
  }
  /** number of live (non-final) fills of a user across all assets */
  pendingCount(user: string): number {
    const s = new Set<string>();
    for (const [k, ids] of this.pendingBy)
      if (k.startsWith(user + '|')) for (const i of ids) if (this.live(i)) s.add(i);
    return s.size;
  }
  /** Free child slots of the user's most used live credit in `asset` (maxChildren if none): a new fill that needs provisional funding of that asset becomes a child of EVERY live credit in it. */
  childSlots(user: string, asset: Asset): number {
    const max = this.cfg.maxChildren ?? 6;
    let free = max;
    for (const i of this.pendingBy.get(this.k(user, asset)) ?? []) {
      const n = this.live(i);
      if (n && this.delta(n, user, asset) > 0n) free = Math.min(free, max - this.liveChildren(n));
    }
    return free;
  }
  /** Deepest live credit of the user in `asset`: a fill that needs provisional funding of that asset gets this depth + 1. -1 = no live credit. */
  creditDepth(user: string, asset: Asset): number {
    let d = -1;
    for (const i of this.pendingBy.get(this.k(user, asset)) ?? []) {
      const n = this.live(i);
      if (n && this.delta(n, user, asset) > 0n) d = Math.max(d, n.depth);
    }
    return d;
  }
  /** Confirmed balance left after every unsettled debit (may be negative when credits already fund some): a debit up to this amount needs no provisional funding. */
  settledCapacity(user: string, asset: Asset): bigint {
    let c = this.settledOf(user, asset) - this.lockedOf(user, asset);
    for (const i of this.pendingBy.get(this.k(user, asset)) ?? []) {
      const n = this.live(i);
      if (n) {
        const x = this.delta(n, user, asset);
        if (x < 0n) c += x;
      }
    }
    return c;
  }
  /** max depth of the user's live fills */
  userDepth(user: string): number {
    let d = 0;
    for (const [k, ids] of this.pendingBy)
      if (k.startsWith(user + '|'))
        for (const i of ids) {
          const n = this.live(i);
          if (n && n.depth > d) d = n.depth;
        }
    return d;
  }
  liveChildren(n: Node): number {
    let c = 0;
    for (const i of n.children) {
      const x = this.nodes.get(i);
      if (x && x.state !== 'REVERTED' && x.state !== 'FINAL') c++;
    }
    return c;
  }
  provisionalExposure(user: string, asset?: Asset): bigint {
    let e = 0n;
    for (const n of this.nodes.values())
      if (n.state === 'PROVISIONAL' || n.state === 'SUBMITTED')
        for (const [k, v] of n.fundedFromProvisional)
          if (asset === undefined ? k.startsWith(user + '|') : k === this.k(user, asset)) e += v;
    return e;
  }

  /** Admission check for a PROSPECTIVE fill (the engine already decided to match): does it respect depth / exposure / queue caps, and what would its parents be? */
  plan(
    rec: FillRec,
    force = false,
  ): { ok: true; depth: number; parents: string[]; funded: Map<string, bigint> } | { ok: false; reason: string } {
    const parents = new Set<string>();
    const funded = new Map<string, bigint>();
    let depth = 0;
    for (const d of rec.deltas) {
      if (d.amount >= 0n) continue;
      const need = -d.amount;
      const pend = this.pend(d.user, d.asset);
      // settled-backed capacity = S + earlier pending DEBITS (credits are provisional)
      let cap = this.settledOf(d.user, d.asset) - this.lockedOf(d.user, d.asset);
      const credits: Node[] = [];
      for (const n of pend) {
        const x = this.delta(n, d.user, d.asset);
        if (x < 0n) cap += x;
        else credits.push(n);
      }
      if (cap >= need) continue; // funded by settled balance: no dependency
      const short = need - cap;
      const provAvail = credits.reduce((a, n) => a + this.delta(n, d.user, d.asset), 0n);
      if (!force && provAvail < short) return { ok: false, reason: 'UNBACKED' }; // not even provisional value covers it: never allowed (no unbacked shares / double spend)
      if (!force && this.provisionalExposure(d.user, d.asset) + short > this.cfg.maxExposure)
        return { ok: false, reason: 'EXPOSURE_CAP' };
      funded.set(this.k(d.user, d.asset), (funded.get(this.k(d.user, d.asset)) ?? 0n) + short);
      for (const n of credits) {
        if (!force && !parents.has(n.rec.id) && this.liveChildren(n) >= (this.cfg.maxChildren ?? 6))
          return { ok: false, reason: 'FANOUT_CAP' };
        parents.add(n.rec.id);
        if (n.depth + 1 > depth) depth = n.depth + 1;
      }
    }
    if (!force && depth > this.cfg.maxDepth) return { ok: false, reason: 'DEPTH_CAP' };
    if (!force)
      for (const d of rec.deltas)
        if (this.pendingCount(d.user) >= this.cfg.maxPendingPerUser) return { ok: false, reason: 'PENDING_CAP' };
    return { ok: true, depth, parents: [...parents], funded };
  }
  /** Apply a fill provisionally. Returns the plan result (rejected fills leave NO state). */
  /** `force` (recovery only): the fill ALREADY matched and is durably queued, so it must be tracked even if today's caps would have refused it. Dependencies are still computed; nothing becomes spendable (the caller quarantines the accounts). */
  apply(rec: FillRec, force = false): ReturnType<ProvisionalLedger['plan']> {
    if (this.nodes.has(rec.id)) return { ok: false, reason: 'DUPLICATE' };
    const p = this.plan(rec, force);
    if (!p.ok) return p;
    const node: Node = {
      rec,
      state: 'PROVISIONAL',
      depth: p.depth,
      parents: new Set(p.parents),
      children: new Set(),
      fundedFromProvisional: p.funded,
    };
    this.nodes.set(rec.id, node);
    for (const par of p.parents) this.nodes.get(par)!.children.add(rec.id);
    for (const d of rec.deltas) {
      const k = this.k(d.user, d.asset);
      const a = this.pendingBy.get(k) ?? [];
      if (!a.includes(rec.id)) a.push(rec.id);
      this.pendingBy.set(k, a);
    }
    return p;
  }
  /** fills whose parents are all FINAL (or in `inBatch`) and which are therefore submittable now */
  submittable(id: string, inBatch: Set<string> = new Set()): boolean {
    const n = this.live(id);
    if (!n || n.state !== 'PROVISIONAL') return false;
    for (const p of n.parents) {
      const pn = this.nodes.get(p)!;
      if (pn.state === 'FINAL') continue;
      if (!inBatch.has(p) || !this.submittable(p, inBatch)) return false;
    }
    return true;
  }
  markSubmitted(id: string) {
    const n = this.live(id);
    if (n && n.state === 'PROVISIONAL') n.state = 'SUBMITTED';
  }
  /** the chain confirmed the fill: its deltas become settled; refuses if a parent is not final (the chain could not have accepted it). */
  confirm(id: string) {
    const n = this.nodes.get(id);
    if (!n || (n.state !== 'PROVISIONAL' && n.state !== 'SUBMITTED')) throw new Error(`confirm ${id}: not live`);
    for (const p of n.parents)
      if (this.nodes.get(p)!.state !== 'FINAL' && !this.sameBatchFinal)
        throw new Error(`confirm ${id}: parent ${p} not final`);
    n.state = 'FINAL';
    for (const d of n.rec.deltas) this.settled.set(this.k(d.user, d.asset), this.settledOf(d.user, d.asset) + d.amount);
  }
  /** confirm several fills of ONE atomic net batch in their execution order (parents inside the batch are confirmed first) */
  private sameBatchFinal = false;
  confirmBatch(ids: string[]) {
    this.sameBatchFinal = true;
    try {
      for (const i of ids) this.confirm(i);
    } finally {
      this.sameBatchFinal = false;
    }
  }
  /** a fill failed on-chain (or was rejected): revert it and every transitive dependent, on BOTH sides of every reverted fill. Settled state is untouched. */
  fail(id: string): RevertReport {
    const out = new Set<string>();
    const users = new Set<string>();
    let maxD = 0;
    const q = [id];
    while (q.length) {
      const i = q.pop()!;
      const n = this.nodes.get(i);
      if (!n || out.has(i) || n.state === 'FINAL' || n.state === 'REVERTED') continue;
      out.add(i);
      n.state = 'REVERTED';
      if (n.depth > maxD) maxD = n.depth;
      for (const d of n.rec.deltas) users.add(d.user);
      for (const c of n.children) q.push(c);
    }
    return { reverted: [...out], users: [...users], fills: out.size, usersCount: users.size, maxDepthReached: maxD };
  }
  /** canonical digest of everything that decides settlement: live fills, their deltas, parents and settled balances (used to prove deterministic recovery) */
  digestParts() {
    const live = [...this.nodes.values()]
      .filter((n) => n.state === 'PROVISIONAL' || n.state === 'SUBMITTED')
      .sort((a, b) => (a.rec.id < b.rec.id ? -1 : 1))
      .map((n) => [
        n.rec.id,
        n.rec.market,
        n.rec.seq,
        n.rec.deltas.map((d) => `${d.user}|${d.asset}|${d.amount}`).sort(),
        [...n.parents].sort(),
      ]);
    const st = [...this.settled].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`);
    return { live, st };
  }
  state(id: string): FillState | undefined {
    return this.nodes.get(id)?.state;
  }
  stats() {
    const c: Record<string, number> = {};
    for (const n of this.nodes.values()) c[n.state] = (c[n.state] ?? 0) + 1;
    return c;
  }
  /** Garbage-collect final/reverted nodes (long runs). A finished node that is still the parent of a live fill is KEPT: submittable() and confirm() read its state. Returns the number of nodes removed. */
  prune(): number {
    let gone = 0;
    for (const [id, n] of this.nodes)
      if ((n.state === 'FINAL' || n.state === 'REVERTED') && this.liveChildren(n) === 0) {
        this.nodes.delete(id);
        gone++;
      }
    for (const [k, ids] of this.pendingBy) {
      const f = ids.filter((i) => this.nodes.has(i));
      if (f.length) this.pendingBy.set(k, f);
      else this.pendingBy.delete(k);
    }
    return gone;
  }
}
export const cashAsset: Asset = 'cash';
export const shAsset = (market: string, outcome: 0 | 1): Asset => `sh:${market}:${outcome}`;
