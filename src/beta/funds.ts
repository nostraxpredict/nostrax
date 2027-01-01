// Moves a user's dollars between the wallet and the trading balance. Both directions need a signature of the user's own wallet; this server only prepares the transaction, pays its network fee and keeps the books right.
//   DEPOSIT   wallet -> trading balance, one transaction.
//   WITHDRAW  trading balance -> wallet: announces it on the contract; FINISH pays it out 30 seconds later (contract rule); CANCEL takes the announcement back.
// The announced amount is locked in the order service BEFORE the announcement exists and until the outcome is known, so no trade can use the money while it is on its way out.
// What is on the chain decides: a page that was closed half way finds the announced withdrawal again and can finish or cancel it.
import { randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import type { BetaAccount } from './db.js';
import type { OrderEntryService } from '../orderentry/service.js';
export type Move = 'DEPOSIT' | 'WITHDRAW' | 'FINISH' | 'CANCEL';
export const MOVES: readonly Move[] = ['DEPOSIT', 'WITHDRAW', 'FINISH', 'CANCEL'];
export interface Prepared {
  hash: Buffer;
  /** after this moment the transaction can no longer be executed */
  validUntilMs: number;
  /** 'failed' = certainly not executed; an unknown outcome throws */
  send(sig: Buffer): Promise<'ok' | 'failed'>;
}
export interface FundsChain {
  /** null = the wallet does not know our dollar yet */
  walletBalance(a: string): Promise<bigint | null>;
  request(a: string): Promise<{ amount: bigint; readyS: number } | null>;
  prepare(a: string, move: Move, amount: bigint): Promise<Prepared>;
}
type Svc = Pick<
  OrderEntryService,
  | 'withdrawableCash'
  | 'requestWithdrawal'
  | 'extendWithdrawal'
  | 'completeWithdrawal'
  | 'withdrawalLocks'
  | 'syncAccount'
>;
export class Refused extends Error {
  constructor(
    readonly code: string,
    m: string,
  ) {
    super(m);
  }
}
interface Op {
  id: string;
  move: Move;
  amount: bigint;
  tx: Prepared;
  lock?: string;
  sent: boolean;
}
/** how long an announced amount stays locked if nothing more happens */
const LOCK_MS = 15 * 60_000,
  LATE_MS = 15_000,
  PER_DAY = 40;
export const MIN_MOVE = 100_000n; // one cent
export class Funds {
  private ops = new Map<string, Op>();
  private busy = new Set<string>();
  private used = new Map<string, { day: number; n: number }>();
  private timers = new Set<NodeJS.Timeout>();
  constructor(
    private readonly c: {
      svc: Svc;
      chain: FundsChain;
      apiKey: (acct: string) => string | undefined;
      now?: () => number;
      /** pause between two tries to read the balance again */
      retryMs?: number;
      log?: (level: 'info' | 'warn', m: string) => void;
    },
  ) {}
  private now(): number {
    return this.c.now?.() ?? Date.now();
  }
  private later(ms: number, f: () => Promise<unknown>): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      void f().catch(() => undefined);
    }, ms);
    t.unref?.();
    this.timers.add(t);
  }
  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }
  private key(acct: string): string {
    const k = this.c.apiKey(acct);
    if (!k) throw new Refused('NOT_READY', 'finish the account setup first');
    return k;
  }
  private free(acct: string): bigint {
    const r = this.c.svc.withdrawableCash(this.key(acct));
    return r.ok ? BigInt(r.amount) : 0n;
  }
  private release(acct: string, executed = false): void {
    for (const l of this.c.svc.withdrawalLocks(acct)) this.c.svc.completeWithdrawal(acct, l.id, executed);
  }
  /** The chain has new numbers for this account. An account with trades on their way cannot be read again yet: tried again until it works. */
  private async resync(acct: string, tries = 4, left = 200): Promise<void> {
    for (let i = 0; i < tries; i++) {
      if ((await this.c.svc.syncAccount(acct).catch(() => ({ ok: false }))).ok) return;
      await new Promise((r) => setTimeout(r, this.c.retryMs ?? 1500));
    }
    if (left > 0) this.later(this.c.retryMs ?? 3000, () => this.resync(acct, 1, left - 1));
    else this.c.log?.('warn', `funds: the balance of ${acct} could not be read again`);
  }
  /** Forgets an operation that can no longer happen; locks that belong to nothing any more are released, but only after the balance was read again. */
  private async tidy(acct: string, a: BetaAccount): Promise<void> {
    const o = this.ops.get(acct);
    if (o) {
      if (this.busy.has(acct) || this.now() < o.tx.validUntilMs + LATE_MS) return;
      this.ops.delete(acct);
      if (o.sent && o.move === 'DEPOSIT') void this.resync(acct);
    }
    if (this.busy.has(acct) || !this.c.svc.withdrawalLocks(acct).length || (await this.c.chain.request(a.address)))
      return;
    if (this.ops.has(acct) || this.busy.has(acct)) return;
    if ((await this.c.svc.syncAccount(acct)).ok && !this.ops.has(acct) && !this.busy.has(acct)) this.release(acct);
  }
  async state(
    a: BetaAccount,
  ): Promise<{ wallet: bigint; free: bigint; request: { amount: bigint; readyS: number } | null }> {
    const acct = `u${a.userId}`;
    this.key(acct);
    await this.tidy(acct, a);
    const [w, request] = await Promise.all([this.c.chain.walletBalance(a.address), this.c.chain.request(a.address)]);
    return { wallet: w ?? 0n, free: this.free(acct), request };
  }
  /** Prepares one step; the answer is what the wallet has to sign. */
  async start(a: BetaAccount, move: Move, amount: bigint): Promise<{ id: string; hash: string; amount: bigint }> {
    const acct = `u${a.userId}`,
      key = this.key(acct);
    if (this.busy.has(acct)) throw new Refused('BUSY', 'still working on the previous step');
    this.busy.add(acct);
    let lock: string | undefined;
    try {
      const day = Math.floor(this.now() / 86_400_000),
        u = this.used.get(acct);
      if (u?.day === day && u.n >= PER_DAY)
        throw new Refused('TOO_MANY', 'too many moves today, please come back tomorrow');
      const old = this.ops.get(acct);
      if (old) {
        if (old.sent && this.now() < old.tx.validUntilMs + LATE_MS)
          throw new Refused('BUSY', 'the network has not answered yet, please try again in two minutes');
        this.ops.delete(acct);
        if (old.lock && old.move === 'WITHDRAW' && !old.sent) this.c.svc.completeWithdrawal(acct, old.lock, false);
      }
      const req = move === 'DEPOSIT' ? null : await this.c.chain.request(a.address);
      if ((move === 'DEPOSIT' || move === 'WITHDRAW') && amount < MIN_MOVE)
        throw new Refused('BAD_AMOUNT', 'enter an amount of at least $0.01');
      if (move === 'DEPOSIT') {
        if (amount > ((await this.c.chain.walletBalance(a.address)) ?? 0n))
          throw new Refused('NOT_ENOUGH', 'there is not that much in the wallet');
      } else if (move === 'WITHDRAW') {
        if (req) throw new Refused('WITHDRAWAL_OPEN', 'finish or cancel the withdrawal that is already waiting');
        const r = await this.c.svc.requestWithdrawal(key, amount, LOCK_MS);
        if (!r.ok)
          throw new Refused(
            'NOT_ENOUGH',
            'that much is not free right now; money in open orders or in trades on their way cannot be withdrawn',
          );
        lock = r.id;
      } else {
        if (!req) throw new Refused('NO_WITHDRAWAL', 'there is no withdrawal waiting');
        amount = req.amount;
        if (move === 'FINISH') {
          if (this.now() < (req.readyS + 1) * 1000) throw new Refused('TOO_EARLY', 'the withdrawal is not ready yet');
          const have = this.c.svc.withdrawalLocks(acct);
          const fits = have.length === 1 && have[0]!.amount === amount;
          if (fits) {
            if (!(await this.c.svc.extendWithdrawal(acct, have[0]!.id, this.now() + LOCK_MS)))
              throw new Refused('TRY_AGAIN', 'please try again');
          } else {
            this.release(acct);
            const r = await this.c.svc.requestWithdrawal(key, amount, LOCK_MS);
            if (!r.ok)
              throw new Refused(
                'NOT_ENOUGH',
                'part of this money is in use now; cancel the withdrawal and start a smaller one',
              );
          }
        }
      }
      const tx = await this.c.chain.prepare(a.address, move, amount),
        id = randomBytes(8).toString('hex');
      this.ops.set(acct, { id, move, amount, tx, ...(lock ? { lock } : {}), sent: false });
      this.used.set(acct, { day, n: (u?.day === day ? u.n : 0) + 1 });
      if (this.used.size > 20_000) this.used.clear();
      this.later(tx.validUntilMs - this.now() + LATE_MS + 1000, () => this.tidy(acct, a));
      lock = undefined;
      return { id, hash: tx.hash.toString('hex'), amount };
    } finally {
      if (lock) this.c.svc.completeWithdrawal(acct, lock, false);
      this.busy.delete(acct);
    }
  }
  /** Takes the signature of the wallet, sends the transaction and waits for the network. */
  async sign(
    a: BetaAccount,
    id: string,
    sigHex: string,
  ): Promise<{ move: Move; amount: bigint; request: { amount: bigint; readyS: number } | null }> {
    const acct = `u${a.userId}`,
      o = this.ops.get(acct);
    this.key(acct);
    if (this.busy.has(acct)) throw new Refused('BUSY', 'still working on the previous step');
    if (!o || o.id !== id || o.sent || this.now() > o.tx.validUntilMs)
      throw new Refused('EXPIRED', 'this took too long, please try again');
    if (
      !/^[0-9a-f]{128}$/.test(sigHex) ||
      !Keypair.fromPublicKey(a.address).verify(o.tx.hash, Buffer.from(sigHex, 'hex'))
    )
      throw new Refused('BAD_SIGNATURE', 'the wallet signature is not valid');
    this.busy.add(acct);
    o.sent = true;
    try {
      const r = await o.tx.send(Buffer.from(sigHex, 'hex'));
      this.ops.delete(acct);
      if (r === 'failed') {
        if (o.lock) this.c.svc.completeWithdrawal(acct, o.lock, false);
        /* FINISH: the announcement is still there, so its lock stays */
        throw new Refused('FAILED', 'the network refused this, nothing was moved; please try again');
      }
      if (o.move === 'FINISH') this.release(acct, true);
      else if (o.move === 'CANCEL') this.release(acct);
      if (o.move === 'DEPOSIT' || o.move === 'FINISH') await this.resync(acct);
      this.c.log?.('info', `funds: ${o.move} ${o.amount} ${acct}`);
      return {
        move: o.move,
        amount: o.amount,
        request: o.move === 'WITHDRAW' ? await this.c.chain.request(a.address) : null,
      };
    } finally {
      this.busy.delete(acct);
    }
  }
}
