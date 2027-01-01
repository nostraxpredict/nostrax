// Settlement transport abstraction (Phase 3.2). A transport only SUBMITS an already-signed batch; every financial/authorization rule is enforced by the contract
// and is therefore identical whichever transport carries the batch. Stellar remains the only authority on whether a fill settled (`fillUsed`).
import { ContractError } from '../onchain/pm.js';
import type { InvokeResult } from '../onchain/stellarCli.js';
import type { Fill } from './engine.js';
import { log } from '../redact.js';

/** 'not-submitted': the transport can prove nothing reached the network (safe to retry anywhere). 'unknown': it may have been sent: ask the chain, never resubmit blindly. */
export type SubmitOutcome = 'not-submitted' | 'unknown';
export class SubmissionError extends ContractError {
  constructor(
    name: string,
    msg: string,
    readonly outcome: SubmitOutcome,
    readonly sentAtMs: number = Date.now(),
  ) {
    super(null, name, msg);
  }
}

export interface SettlementTransport {
  readonly name: string;
  /** `slot` is a concurrency label (an account name for direct submission, an opaque label for a relayer pool). One batch per slot at a time. */
  settleBatch(slot: string, fills: Fill[]): Promise<InvokeResult>;
  /** Authoritative: has this fill id been consumed on-chain? */
  fillUsed(fillId: string): Promise<boolean>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Primary transport with a fallback. Failover rule (safety first):
 *  - contract-level refusals are final: rethrown (the other transport would get the same answer from the same contract);
 *  - 'not-submitted' errors may go to the fallback immediately (provably never sent);
 *  - 'unknown' outcomes are RECONCILED FIRST: poll the chain until the uncertain tx can no longer land (its time bounds + margin) and only if the batch is
 *    still unused is it sent through the fallback. Batches are atomic and fill ids are replay-protected on-chain, so even a late straggler can only
 *    produce AlreadySettled, never a double fill. */
export class FailoverTransport implements SettlementTransport {
  readonly name: string;
  readonly stats = { primaryOk: 0, failedOver: 0, recoveredFromUnknown: 0, fellBackAfterUnknown: 0 };
  constructor(
    private readonly primary: SettlementTransport,
    private readonly fallback: SettlementTransport,
    private readonly o: { slotFor: (slot: string) => string; settleWindowMs?: number; pollMs?: number },
  ) {
    this.name = `${primary.name}+failover(${fallback.name})`;
  }
  async settleBatch(slot: string, fills: Fill[]): Promise<InvokeResult> {
    const t0 = Date.now();
    try {
      const r = await this.primary.settleBatch(slot, fills);
      this.stats.primaryOk++;
      return r;
    } catch (e) {
      const se = e instanceof SubmissionError ? e : null;
      if (!se) {
        if (e instanceof ContractError && e.code !== null) throw e;
        /* contract refusal: final */
        if (!(e instanceof ContractError)) throw e;
      }
      if (
        se?.outcome === 'not-submitted' ||
        (!se &&
          e instanceof ContractError &&
          e.code === null &&
          /Channels:(FEE_LIMIT_EXCEEDED|POOL_CAPACITY|INVALID_)/.test(e.name2))
      ) {
        this.stats.failedOver++;
        log('warn', `transport failover (not submitted): ${e instanceof Error ? e.message.slice(0, 120) : ''}`);
        return this.fallback.settleBatch(this.o.slotFor(slot), fills);
      }
      if (!se) throw e; // a known contract-level or tx-level refusal: not a transport problem
      // UNKNOWN: reconcile before anything else
      const window = this.o.settleWindowMs ?? 60_000,
        poll = this.o.pollMs ?? 3_000;
      const until = Math.max(t0, se.sentAtMs) + window;
      for (;;) {
        if (await this.primary.fillUsed(fills[0]!.fillId)) {
          this.stats.recoveredFromUnknown++;
          const now = Date.now();
          return {
            out: 'recovered: fill id already used on-chain',
            txHash: null,
            ms: now - t0,
            startedAt: t0,
            endedAt: now,
          };
        }
        if (Date.now() >= until) break;
        await sleep(poll);
      }
      if (await this.primary.fillUsed(fills[0]!.fillId)) {
        this.stats.recoveredFromUnknown++;
        const now = Date.now();
        return {
          out: 'recovered: fill id already used on-chain',
          txHash: null,
          ms: now - t0,
          startedAt: t0,
          endedAt: now,
        };
      }
      this.stats.fellBackAfterUnknown++;
      log('warn', 'transport failover after reconciled unknown outcome (batch confirmed unused)');
      return this.fallback.settleBatch(this.o.slotFor(slot), fills);
    }
  }
  fillUsed(id: string) {
    return this.primary.fillUsed(id);
  }
}
