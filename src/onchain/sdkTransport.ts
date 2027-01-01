// Direct Stellar SDK settlement transport (F-24): no CLI subprocess per call. The submitter account is the transaction source (it pays the fee and is
// the contract's `submitter` authorizer through source-account auth). One in-flight transaction per submitter account.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  Account,
  Address,
  Contract,
  FeeBumpTransaction,
  SorobanDataBuilder,
  Keypair,
  Networks,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import type { InvokeResult } from './stellarCli.js';
import { PM_ERRORS } from './stellarCli.js';
import { ContractError } from './pm.js';
import { SubmissionError, type SettlementTransport } from '../clob/transport.js';
import { batchSc, orderSc, orderOnlySc, netArgs, groupArgs, type GroupExec } from './channels.js';
import type { Order, SignedOrder } from '../clob/message.js';
import type { Fill } from '../clob/engine.js';
import { redact } from '../redact.js';
import { listedId, listedRulesSc, type ListedRules } from '../market/listed.js';
const run = promisify(execFile);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface SdkCfg {
  /** A ready connection (e.g. main + backup, failoverRpc.ts) instead of rpcUrl. */
  server?: rpc.Server;
  /** F-82: total time (ms) the steps BEFORE submission (account read, simulation) are retried on RPC faults such as HTTP 429. Nothing has been sent at that point, so a retry cannot duplicate a settlement. Default 12000; 0 = no retry. */
  prepRetryMs?: number;
  /** Where signing keys come from on a host without the Stellar CLI key store (returns the secret for a key name, or undefined to fall back to the CLI). Must read from the environment only. */
  keySource?: (name: string) => string | undefined;
  /** Saves RPC quota (Phase 4.4.1). Durability of the contract's `Used(fill_id)` entry (v6.3+: temporary). When set: (a) ONE getLedgerEntries per second covers all in-flight batches instead of polling every transaction,
   *  followed by one getTransaction per batch; (b) a submitter's next sequence number is remembered after a CONFIRMED transaction and re-read after anything else. */ usedDurability?:
    'temporary' | 'persistent';
  /** How long the shared watch is used before polling the transaction directly (ms). Default 12000. */
  watchMs?: number;
  /** Extra inclusion-fee BID per operation (stroops; a fee bump counts 2 operations). A bid is a ceiling: the network charges the ledger's clearing price, but a transaction outbid in a full ledger is dropped and its market waits out the unknown-outcome window. Bounded by MAX_INCLUSION_BID. Default 0. */
  inclusionBid?: number;
  /** Lifetime of a settlement transaction (s, its upper time bound). Default 45. A shorter life frees the market of a dropped transaction sooner; too short a life expires transactions that are only queued (measured p99 inclusion about 25 s). */
  txLifetimeS?: number;
  /** Delay before the first confirmation poll (ms). Default 2000. */
  firstPollMs?: number;
  /** First retry delay (ms), doubled up to 3 s with jitter. Default 300. */
  prepBackoffMs?: number;
  /** Per-request HTTP timeout (ms). Without one a hung request holds its submitter for ever. A timed-out sendTransaction is an UNKNOWN outcome, as before. Default 15000. */
  rpcTimeoutMs?: number;
  /** POLICY ceiling on one transaction's declared resource fee (stroops). The protocol itself allows more when the inner transaction is fee-bumped (Phase 4.4 WP2); this is the circuit breaker. Default 20e9 (2,000 XLM). */
  maxResourceFeeStroops?: bigint;
  configDir: string;
  contractId: string;
  rpcUrl?: string;
  readSource: string;
  /** Name of ONE fee-paying account (Stellar CLI key). When set, every settlement transaction is wrapped in a fee bump paid by this account: the submitter accounts only provide a sequence number and the contract's submitter authorization, and never need XLM for fees. */
  method?: 'settle_batch' | 'settle_batch_tolerant' | 'settle_net' | 'settle_grouped';
  /** Fractional safety margin added to the SIMULATED cpu instructions, read/write bytes and resource fee (0 = none). Needed for wallet-funded fills: the real token (SAC/trustline) path can execute above the simulated budget and the transaction then fails with resource_limit_exceeded (Phase 4.1, F-42). */
  resourceMargin?: number;
  feeSource?: string;
  pollMs?: number;
  confirmTimeoutMs?: number;
}
/** Phase 4.3.3 stage timestamps (ms since epoch, local clock) of ONE settlement transaction. closeS = ledger close time (unix seconds, from the network, 1 s precision). */
export interface StageTiming {
  slot: string;
  method: string;
  hash?: string;
  t0: number;
  acct?: number;
  simStart?: number;
  simEnd?: number;
  built?: number;
  signed?: number;
  feeBumped?: number;
  sendStart?: number;
  sendAck?: number;
  confirmed?: number;
  ledger?: number;
  closeS?: number;
  polls?: number;
  outcome: 'success' | 'failed' | 'sim-rejected' | 'send-rejected' | 'unknown' | 'expired';
}
/** Policy ceiling on the extra inclusion bid (stroops per operation): 0.5 XLM. */
export const MAX_INCLUSION_BID = 5_000_000;
export class SdkTransport implements SettlementTransport {
  readonly name = 'direct-sdk';
  private readonly server: rpc.Server;
  private readonly keys = new Map<string, Keypair>();
  private readonly chainByKey = new Map<string, Promise<unknown>>();
  readonly timings: StageTiming[] = [];
  readonly stats = {
    submitted: 0,
    simRejected: 0,
    sendRejected: 0,
    unknown: 0,
    txFailed: 0,
    feeBumped: 0,
    prepRetries: 0,
    expired: 0,
    simMsTotal: 0,
    confirmMsTotal: 0,
  };
  constructor(private readonly c: SdkCfg) {
    const bid = c.inclusionBid ?? 0;
    if (!Number.isInteger(bid) || bid < 0 || bid > MAX_INCLUSION_BID)
      throw new Error(`inclusionBid must be a whole number of stroops between 0 and ${MAX_INCLUSION_BID}`);
    this.server =
      c.server ??
      new rpc.Server(c.rpcUrl ?? process.env['PM_RPC_URL'] ?? 'https://soroban-testnet.stellar.org', {
        timeout: c.rpcTimeoutMs ?? 15_000,
      }); /* PM_RPC_URL (e.g. a provider URL with a key) comes ONLY from the environment; redact() masks it in logs */
  }
  private async key(name: string): Promise<Keypair> {
    let k = this.keys.get(name);
    const ext = k ? undefined : this.c.keySource?.(name);
    if (ext) {
      k = Keypair.fromSecret(ext);
      this.keys.set(name, k);
    }
    if (!k) {
      const { stdout } = await run('stellar', ['--config-dir', this.c.configDir, 'keys', 'secret', name]);
      k = Keypair.fromSecret(stdout.trim());
      this.keys.set(name, k);
    }
    return k;
  }
  private serial<T>(k: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chainByKey.get(k) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.chainByKey.set(
      k,
      next.catch(() => undefined),
    );
    return next;
  }

  private readonly nextSeq = new Map<string, string>();
  private watch = new Map<string, { key: xdr.LedgerKey; hit: () => void }>();
  private watchTimer: NodeJS.Timeout | null = null;
  private usedKey(fillId: string): xdr.LedgerKey {
    return xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(this.c.contractId).toScAddress(),
        key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Used'), xdr.ScVal.scvBytes(Buffer.from(fillId, 'hex'))]),
        durability:
          this.c.usedDurability === 'persistent'
            ? xdr.ContractDataDurability.persistent
            : xdr.ContractDataDurability.temporary,
      }),
    );
  }
  /** Resolves true when the fill id is recorded on-chain, false at the deadline. All waiting batches share one request per tick; a failed tick is simply retried (with back-off). It only says WHEN to ask for the transaction itself. */
  private waitUsed(fillId: string, deadline: number): Promise<boolean> {
    return new Promise((done) => {
      const key = this.usedKey(fillId),
        k = key.toXDR('base64');
      const t = setTimeout(
        () => {
          this.watch.delete(k);
          done(false);
        },
        Math.max(0, deadline - Date.now()),
      );
      this.watch.set(k, {
        key,
        hit: () => {
          clearTimeout(t);
          this.watch.delete(k);
          done(true);
        },
      });
      this.armWatch(1000);
    });
  }
  private watchErrs = 0;
  private armWatch(ms: number) {
    this.watchTimer ??= setTimeout(() => {
      void (async () => {
        const all = [...this.watch].slice(0, 200);
        try {
          const res = await this.server.getLedgerEntries(...all.map(([, w]) => w.key));
          this.watchErrs = 0;
          for (const e of res.entries) this.watch.get(e.key.toXDR('base64'))?.hit();
        } catch {
          this.watchErrs++;
        } finally {
          this.watchTimer = null;
          if (this.watch.size) this.armWatch(Math.min(1000 * 2 ** this.watchErrs, 8000));
        }
      })();
    }, ms);
  }

  async fillUsed(fillId: string): Promise<boolean> {
    const src = await this.key(this.c.readSource);
    const acct = await this.server.getAccount(src.publicKey());
    const tx = new TransactionBuilder(acct, { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(new Contract(this.c.contractId).call('fill_used', xdr.ScVal.scvBytes(Buffer.from(fillId, 'hex'))))
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`fill_used simulation: ${sim.error.slice(0, 120)}`);
    return scValToNative((sim as rpc.Api.SimulateTransactionSuccessResponse).result!.retval) === true;
  }

  /** Rules of listed markets (v6.8) that may still have to be opened. The first batch of such a market carries its rules (`settle_batch_open`): opening and trading are ONE transaction, so there is no moment in which one exists without the other. */
  private readonly toOpen = new Map<string, ListedRules>();
  registerListed(id: string, rules: ListedRules): void {
    if (listedId(rules) !== id) throw new Error(`rules do not belong to market ${id}`);
    this.toOpen.set(id, rules);
  }
  settleBatch(slot: string, fills: Fill[]): Promise<InvokeResult> {
    const ids = this.toOpen.size
      ? [...new Set(fills.map((f) => f.a.order.marketId))].filter((i) => this.toOpen.has(i))
      : [];
    if (ids.length) {
      if (this.c.method) throw new SubmissionError('Sdk:Config', 'listed markets need settle_batch', 'not-submitted');
      const rules = xdr.ScVal.scvVec(ids.map((i) => listedRulesSc(this.toOpen.get(i)!)));
      const w = this.c.usedDurability && fills.length ? [{ watch: fills[0]!.fillId }] : [];
      // attaching the rules again is harmless (the contract skips an open market); they are left out only after a CONFIRMED success
      return this.serial(slot, () => this.doInvoke(slot, 'settle_batch_open', ...w, rules, batchSc(fills))).then(
        (r) => {
          for (const i of ids) this.toOpen.delete(i);
          return r;
        },
      );
    }
    if (this.c.usedDurability && !this.c.method && fills.length)
      return this.serial(slot, () => this.doInvoke(slot, 'settle_batch', { watch: fills[0]!.fillId }, batchSc(fills)));
    if (this.c.method === 'settle_net') {
      const a = netArgs(fills);
      const salt = nativeToScVal(BigInt(Date.now()) * 1000n + BigInt(this.netSalt++ % 1000), { type: 'u64' });
      return this.serial(slot, () => this.doInvoke(slot, 'settle_net', salt, a.orders, a.fills));
    }
    return this.serial(slot, () => this.doInvoke(slot, this.c.method ?? 'settle_batch', batchSc(fills)));
  }
  private netSalt = 0;
  /** v6.2 experiment: one taker order against N maker orders in one transaction (`settle_grouped`). */
  settleGrouped(slot: string, groupId: string, taker: SignedOrder, fills: GroupExec[]): Promise<InvokeResult> {
    return this.serial(slot, () => this.doInvoke(slot, 'settle_grouped', ...groupArgs(groupId, taker, fills)));
  }
  /** Phase 4.2: reserve collateral (wallet buy) / lock shares (wallet sell) for signed wallet orders. All-or-nothing per call. */
  reserveOrders(slot: string, orders: SignedOrder[]): Promise<InvokeResult> {
    return this.serial(slot, () => this.doInvoke(slot, 'reserve_orders', xdr.ScVal.scvVec(orders.map(orderSc))));
  }
  /** Platform-side cancel + refund of wallet orders whose book life ended (the refund always goes to the order's wallet). */
  cancelOrders(slot: string, orders: Order[]): Promise<InvokeResult> {
    return this.serial(slot, () => this.doInvoke(slot, 'cancel_orders', xdr.ScVal.scvVec(orders.map(orderOnlySc))));
  }
  /** Read-only contract call through simulation (no transaction, no fee). */
  async view(method: string, args: xdr.ScVal[]): Promise<unknown> {
    // the public RPC sheds load with 'preflight queue full' (-32004) / 429: back off and retry reads (reads are idempotent)
    for (let a = 0; ; a++) {
      try {
        return await this.viewOnce(method, args);
      } catch (e) {
        const m = String((e as { message?: string }).message ?? e) + JSON.stringify((e as object) ?? {});
        if (a >= 8 || !/-32004|queue full|429|Account not found|ECONNRESET|ETIMEDOUT|fetch failed|socket/i.test(m))
          throw e;
        await new Promise((r) => setTimeout(r, 400 * (a + 1) + Math.random() * 300));
      }
    }
  }
  private async viewOnce(method: string, args: xdr.ScVal[]): Promise<unknown> {
    const src = await this.key(this.c.readSource);
    const acct = await this.server.getAccount(src.publicKey());
    const tx = new TransactionBuilder(acct, { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(new Contract(this.c.contractId).call(method, ...args))
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`${method} simulation: ${sim.error.slice(0, 120)}`);
    return scValToNative((sim as rpc.Api.SimulateTransactionSuccessResponse).result!.retval);
  }
  /** Authoritative read of an order's remaining reservation (0 = none / released / consumed). */
  async reservedOf(orderHashHex: string): Promise<bigint> {
    return BigInt(
      (await this.view('reserved', [xdr.ScVal.scvBytes(Buffer.from(orderHashHex, 'hex'))])) as bigint | number | string,
    );
  }
  async balanceOf(user: string): Promise<bigint> {
    return BigInt((await this.view('balance', [new Address(user).toScVal()])) as bigint | number);
  }
  async sharesOf(marketId: string, user: string, outcome: 0 | 1): Promise<bigint> {
    return BigInt(
      (await this.view('shares', [
        xdr.ScVal.scvBytes(Buffer.from(marketId, 'hex')),
        new Address(user).toScVal(),
        xdr.ScVal.scvU32(outcome),
      ])) as bigint | number,
    );
  }
  /** Build an inner transaction whose declared resource fee exceeds the uint32 fee field (only valid inside a fee bump). The declared fee is the simulated minimum (plus the configured margin already applied to `sim`). */
  private buildOversizeInner(
    tx: Transaction,
    sim: rpc.Api.SimulateTransactionSuccessResponse,
  ): { inner: Transaction; res: bigint } {
    const res = BigInt(sim.minResourceFee);
    const cap = this.c.maxResourceFeeStroops ?? 20_000_000_000n;
    if (res > cap)
      throw new SubmissionError(
        'Sdk:FeeCap',
        `declared resource fee ${res} stroops exceeds the policy ceiling ${cap} (circuit breaker)`,
        'not-submitted',
      );
    const small = {
      ...sim,
      minResourceFee: '1000',
      transactionData: new SorobanDataBuilder(sim.transactionData.build()).setResourceFee(1000n),
    } as rpc.Api.SimulateTransactionSuccessResponse;
    const placeholder = rpc.assembleTransaction(tx, small).build();
    const env = xdr.TransactionEnvelope.fromXDR(placeholder.toEnvelope().toXDR()) as unknown as {
      v1: { tx: { fee: number; ext: { sorobanData: { resourceFee: bigint } } } };
    };
    env.v1.tx.ext.sorobanData.resourceFee = res; // the inclusion part stays small (placeholder fee); the fee bump pays resourceFee + inclusion
    return {
      inner: TransactionBuilder.fromXDR(
        (env as unknown as xdr.TransactionEnvelope).toXDR('base64'),
        Networks.TESTNET,
      ) as Transaction,
      res,
    };
  }
  private async doInvoke(
    slot: string,
    method: string,
    ...rest: (xdr.ScVal | { watch: string })[]
  ): Promise<InvokeResult> {
    const w0 = rest[0];
    const watchId = w0 && 'watch' in w0 ? (w0 as { watch: string }).watch : null;
    const args = (watchId ? rest.slice(1) : rest) as xdr.ScVal[];
    const startedAt = Date.now();
    const kp = await this.key(slot);
    const T: StageTiming = { slot, method, t0: startedAt, outcome: 'unknown' };
    this.timings.push(T);
    let tx!: Transaction,
      sim!: rpc.Api.SimulateTransactionResponse,
      s0 = 0;
    const prepBy = startedAt + (this.c.prepRetryMs ?? 12_000);
    let step = 'getAccount';
    for (let n = 0; ; n++) {
      // account read + build + simulation as ONE unit, so a late retry never carries an old sequence number or expired time bounds
      try {
        step = 'getAccount';
        const known = n === 0 ? this.nextSeq.get(slot) : undefined;
        this.nextSeq.delete(slot);
        const acct: Account = known ? new Account(kp.publicKey(), known) : await this.server.getAccount(kp.publicKey());
        T.acct = Date.now();
        tx = new TransactionBuilder(acct, { fee: '1000', networkPassphrase: Networks.TESTNET })
          .addOperation(new Contract(this.c.contractId).call(method, new Address(kp.publicKey()).toScVal(), ...args))
          .setTimeout(this.c.txLifetimeS ?? 45)
          .build();
        step = 'simulate';
        s0 = T.simStart = Date.now();
        sim = await this.server.simulateTransaction(tx);
        break;
      } catch (e) {
        const wait =
          Math.min((this.c.prepBackoffMs ?? 300) * 2 ** Math.min(n, 10), 3000) * (0.75 + Math.random() * 0.5);
        if (Date.now() + wait >= prepBy)
          throw new SubmissionError('Sdk:Rpc', `${step}: ${redact(e).slice(0, 120)}`, 'not-submitted');
        this.stats.prepRetries++;
        await sleep(wait);
      }
    }
    T.simEnd = Date.now();
    this.stats.simMsTotal += T.simEnd - s0;
    if (rpc.Api.isSimulationError(sim)) {
      T.outcome = 'sim-rejected';
      this.stats.simRejected++;
      const m = /Error\(Contract, #(\d+)\)/.exec(sim.error);
      throw new ContractError(
        m ? Number(m[1]) : null,
        m ? (PM_ERRORS[Number(m[1])] ?? `Contract#${m[1]}`) : 'SimulationFailed',
        `simulation: ${sim.error.slice(0, 200)}`,
      );
    }
    if (this.c.resourceMargin) {
      const d = (sim as rpc.Api.SimulateTransactionSuccessResponse).transactionData;
      const cur = d.build();
      const m = 1 + this.c.resourceMargin;
      const r = cur.resources;
      d.setResources(
        Math.ceil(Number(r.instructions) * m),
        Math.ceil(Number(r.diskReadBytes) * m),
        Math.ceil(Number(r.writeBytes) * m),
      );
      d.setResourceFee(BigInt(Math.ceil(Number(cur.resourceFee) * m)));
      (sim as rpc.Api.SimulateTransactionSuccessResponse).minResourceFee = String(
        Math.ceil(Number((sim as rpc.Api.SimulateTransactionSuccessResponse).minResourceFee) * m),
      );
    }
    let inner!: Transaction;
    let bigRes: bigint | null = null;
    try {
      inner = rpc.assembleTransaction(tx, sim).build();
    } catch (e) {
      const m = String((e as Error).message ?? e);
      if (!/maximum uint32|exceeds the maximum/i.test(m))
        throw new SubmissionError('Sdk:Build', redact(m).slice(0, 160), 'not-submitted');
      // The SDK refuses to BUILD a transaction whose fee field would exceed 2^32-1 stroops. The network does not: since protocol 23 an inner transaction wrapped in a fee bump may declare a
      // resource fee above its own fee field (stellar-core TransactionFrame::getInclusionFee / FeeBumpTransactionFrame; verified live, evidence/phase44/feelimits). Without a fee source this is a real limit.
      if (!this.c.feeSource)
        throw new SubmissionError(
          'Sdk:FeeCap',
          `transaction fee exceeds the 32-bit limit and no fee-bump source is configured: ${redact(m).slice(0, 140)}`,
          'not-submitted',
        );
      try {
        ({ inner, res: bigRes } = this.buildOversizeInner(tx, sim as rpc.Api.SimulateTransactionSuccessResponse));
      } catch (e2) {
        if (e2 instanceof SubmissionError) throw e2;
        throw new SubmissionError(
          'Sdk:Build',
          redact(String((e2 as Error).message ?? e2)).slice(0, 160),
          'not-submitted',
        );
      }
    }
    T.built = Date.now();
    inner.sign(kp);
    T.signed = Date.now();
    let built: Transaction | FeeBumpTransaction = inner;
    if (this.c.feeSource) {
      const fk = await this.key(this.c.feeSource);
      built = TransactionBuilder.buildFeeBumpTransaction(
        fk,
        bigRes !== null
          ? String(((bigRes + BigInt(inner.fee)) * 5n) / 8n + 1n)
          : String(
              Math.ceil(Number(inner.fee) * 1.1) + (this.c.inclusionBid ?? 0) /* per-operation base fee of the bump */,
            ),
        inner,
        Networks.TESTNET,
      );
      built.sign(fk);
      this.stats.feeBumped++;
      T.feeBumped = Date.now();
    }
    this.stats.submitted++;
    const sentAt = (T.sendStart = Date.now());
    let send;
    try {
      send = await this.server.sendTransaction(built);
    } catch (e) {
      this.stats.unknown++;
      throw new SubmissionError('Sdk:Send', `sendTransaction: ${redact(e).slice(0, 120)}`, 'unknown', sentAt);
    }
    T.sendAck = Date.now();
    T.hash = (send as { hash?: string }).hash;
    if (send.status === 'ERROR' || send.status === 'TRY_AGAIN_LATER') {
      T.outcome = 'send-rejected';
      this.stats.sendRejected++;
      let why = '';
      try {
        why =
          ' ' +
          String(
            (send as { errorResult?: { result(): { switch(): { name: string } } } }).errorResult?.result().switch()
              .name ?? '',
          ) +
          ' ' +
          JSON.stringify((send as { errorResult?: unknown }).errorResult ?? send, (_k, v) =>
            typeof v === 'bigint' ? v.toString() : v,
          ).slice(0, 300);
      } catch {
        /* undecodable */
      }
      throw new SubmissionError(
        `Sdk:${send.status}`,
        `network refused the transaction (${send.status}${why})`,
        'not-submitted',
        sentAt,
      );
    }
    const hash = send.hash;
    const deadline = sentAt + (this.c.confirmTimeoutMs ?? 60_000);
    T.polls = 0;
    // a ledger closes about every 5 s: asking from the first second only burns the RPC provider's quota (measured: 7 polls per transaction, three quarters of all requests, HTTP 429). Errors back off instead of hammering a throttled provider.
    let errs = 0;
    if (watchId) await this.waitUsed(watchId, Math.min(deadline - 5_000, sentAt + (this.c.watchMs ?? 12_000)));
    else await sleep(this.c.firstPollMs ?? 2_000); // after 12 s ask for the transaction itself: a transaction that FAILED on-chain never records its fills
    while (Date.now() < deadline) {
      T.polls++;
      let g;
      try {
        g = await this.server.getTransaction(hash);
        errs = 0;
      } catch {
        errs++;
        await sleep(Math.min((this.c.pollMs ?? 1_200) * 2 ** errs, 8_000));
        continue;
      }
      if (g.status === 'SUCCESS') {
        if (this.c.usedDurability) this.nextSeq.set(slot, inner.sequence);
        const endedAt = Date.now();
        T.confirmed = endedAt;
        T.outcome = 'success';
        T.ledger = (g as { ledger?: number }).ledger;
        T.closeS = Number((g as { createdAt?: number | string }).createdAt);
        this.stats.confirmMsTotal += endedAt - sentAt;
        return {
          out: JSON.stringify({ hash, status: 'confirmed' }),
          txHash: hash,
          ms: endedAt - startedAt,
          startedAt,
          endedAt,
        };
      }
      // PROOF that the transaction can never land, from ONE answer of the RPC: it is in no ledger the node knows (whose history starts before we sent it), and the newest of those ledgers already closed after the
      // transaction's upper time bound. Network time only, no local clock. Then a resubmission cannot double-settle, and the market need not wait out the unknown-outcome window.
      if (g.status === 'NOT_FOUND') {
        const maxTime = Number(inner.timeBounds?.maxTime ?? 0),
          latest = Number(g.latestLedgerCloseTime),
          oldest = Number(g.oldestLedgerCloseTime);
        if (maxTime > 0 && latest > maxTime && oldest > 0 && oldest < maxTime - (this.c.txLifetimeS ?? 45) - 60) {
          T.outcome = 'expired';
          this.stats.expired++;
          throw new SubmissionError(
            'Sdk:Expired',
            `transaction ${hash} expired unseen: ledger ${g.latestLedger} closed after its time bound`,
            'not-submitted',
          );
        }
        await sleep((this.c.pollMs ?? 1_200) * (watchId && Date.now() - sentAt > 12_000 ? 2.5 : 1));
        continue;
      }
      if (g.status === 'FAILED') {
        T.outcome = 'failed';
        T.confirmed = Date.now();
        T.ledger = (g as { ledger?: number }).ledger;
        this.stats.txFailed++;
        throw new ContractError(null, 'TxFailed', `transaction ${hash} failed on-chain`);
      }
    }
    this.stats.unknown++;
    throw new SubmissionError('Sdk:ConfirmTimeout', `no confirmation for ${hash} within the window`, 'unknown', sentAt);
  }
}
