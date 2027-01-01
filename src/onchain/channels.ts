// OpenZeppelin Channels (hosted, Testnet) submission for pm_exchange `settle_batch`. SPIKE (Phase 3.1 follow-up): the matcher key signs ONLY the Soroban
// authorization entry of the call; the Channels service picks a channel account as the transaction source, builds, simulates and fee-bumps it.
// Result: no per-submitter XLM accounts, no per-account sequence numbers, no on-chain submitter set needed (the matcher is the single auth key).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  Address,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  Account,
  authorizeEntry,
  nativeToScVal,
  rpc,
  xdr,
  Contract,
} from '@stellar/stellar-sdk';
import { ChannelsClient, PluginExecutionError, PluginTransportError } from '@openzeppelin/relayer-plugin-channels';
import { ExchangeChain, type ExCfg } from './exchange.js';
import { ContractError } from './stellarCli.js';
import type { InvokeResult } from './stellarCli.js';
import type { Fill } from '../clob/engine.js';
import type { SignedOrder } from '../clob/message.js';
import { redact } from '../redact.js';
import { SubmissionError, type SettlementTransport } from '../clob/transport.js';
import { SdkTransport } from './sdkTransport.js';
const run = promisify(execFile);

const sym = (k: string) => xdr.ScVal.scvSymbol(k);
const map = (entries: [string, xdr.ScVal][]) =>
  xdr.ScVal.scvMap(
    [...entries].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => new xdr.ScMapEntry({ key: sym(k), val: v })),
  );
const u32 = (n: number) => xdr.ScVal.scvU32(n);
const u64 = (n: bigint) => nativeToScVal(n, { type: 'u64' });
const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' });
const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, 'hex'));
export const orderOnlySc = (o: SignedOrder['order']) =>
  map([
    ['market_id', bytes(o.marketId)],
    ['maker', new Address(o.maker).toScVal()],
    ['outcome', u32(o.outcome)],
    ['side', u32(o.side)],
    ['price', u64(o.price)],
    ['qty', i128(o.qty)],
    ['expiry', u64(o.expiry)],
    ['nonce', u64(o.nonce)],
    ['max_fee', i128(o.maxFee ?? 0n)],
    ['flags', u32(o.flags ?? 0)],
  ]);
export const orderSc = (s: SignedOrder) => {
  const o = s.order;
  return map([
    [
      'order',
      map([
        ['market_id', bytes(o.marketId)],
        ['maker', new Address(o.maker).toScVal()],
        ['outcome', u32(o.outcome)],
        ['side', u32(o.side)],
        ['price', u64(o.price)],
        ['qty', i128(o.qty)],
        ['expiry', u64(o.expiry)],
        ['nonce', u64(o.nonce)],
        ['max_fee', i128(o.maxFee ?? 0n)],
        ['flags', u32(o.flags ?? 0)],
      ]),
    ],
    ['sig', bytes(s.sig)],
  ]);
};
const KIND = { TRADE: 0, MINT: 1, MERGE: 2 } as const;
export const batchSc = (fills: Fill[]) =>
  xdr.ScVal.scvVec(
    fills.map((f) =>
      map([
        ['fill_id', bytes(f.fillId)],
        ['kind', u32(KIND[f.kind])],
        ['a', orderSc(f.a)],
        ['b', orderSc(f.b)],
        ['qty', i128(f.qty)],
        ['price', u64(f.price)],
        ['taker', u32(f.taker ?? 0)],
      ]),
    ),
  );

/** v6.2 EXPERIMENT (Phase 4.3.3): one taker order + N maker executions for `settle_grouped`. */
export interface GroupExec {
  kind: 'TRADE' | 'MINT' | 'MERGE';
  maker: SignedOrder;
  qty: bigint;
  price: bigint;
}
export function groupArgs(groupId: string, taker: SignedOrder, fills: GroupExec[]): xdr.ScVal[] {
  return [
    bytes(groupId),
    orderSc(taker),
    xdr.ScVal.scvVec(
      fills.map((f) =>
        map([
          ['kind', u32(KIND[f.kind])],
          ['maker', orderSc(f.maker)],
          ['qty', i128(f.qty)],
          ['price', u64(f.price)],
        ]),
      ),
    ),
  ];
}

/** C4 (Phase 4.3): deduplicated signed orders + ordered execution records (indexes) for `settle_net`. Returns [orders, fills]. */
export function netArgs(fills: Fill[]): { orders: xdr.ScVal; fills: xdr.ScVal; nOrders: number } {
  const idx = new Map<string, number>();
  const ords: SignedOrder[] = [];
  const ix = (s: SignedOrder) => {
    const k = `${s.order.maker}|${s.order.marketId}|${s.order.nonce}`;
    let i = idx.get(k);
    if (i === undefined) {
      i = ords.length;
      idx.set(k, i);
      ords.push(s);
    }
    return i;
  };
  const nf = fills.map((f) =>
    map([
      ['kind', u32(KIND[f.kind])],
      ['a', u32(ix(f.a))],
      ['b', u32(ix(f.b))],
      ['qty', i128(f.qty)],
      ['price', u64(f.price)],
      ['taker', u32(f.taker ?? 0)],
    ]),
  );
  return { orders: xdr.ScVal.scvVec(ords.map(orderSc)), fills: xdr.ScVal.scvVec(nf), nOrders: ords.length };
}

export interface ChannelsCfg extends ExCfg {
  apiKey: string;
  baseUrl?: string;
  pluginId?: string;
  /* set for the self-hosted relayer (plugin mode) */
  rpcUrl?: string;
  matcherName: string;
  sourceForSimulation: string;
}

/** `settleBatch(slot, fills)`: `slot` is only a concurrency label for the dispatcher; every call is authorised by the single matcher key. */
export class ChannelsChain extends ExchangeChain implements SettlementTransport {
  private readonly client: ChannelsClient;
  private readonly server: rpc.Server;
  private matcherKp?: Keypair;
  private srcAddr?: string;
  private matcherAddr?: string;
  readonly stats = { submitted: 0, poolCapacity: 0, rejected: 0, transport: 0 };
  constructor(readonly ch: ChannelsCfg) {
    super(ch);
    this.client = new ChannelsClient(
      ch.pluginId
        ? { pluginId: ch.pluginId, baseUrl: ch.baseUrl ?? 'http://127.0.0.1:8080', apiKey: ch.apiKey, timeout: 90_000 }
        : { baseUrl: ch.baseUrl ?? 'https://channels.openzeppelin.com/testnet', apiKey: ch.apiKey },
    );
    this.server = new rpc.Server(ch.rpcUrl ?? 'https://soroban-testnet.stellar.org');
  }
  private async init() {
    if (this.matcherKp) return;
    const { stdout } = await run('stellar', ['--config-dir', this.ch.configDir, 'keys', 'secret', this.ch.matcherName]); // secret stays in memory, never logged
    this.matcherKp = Keypair.fromSecret(stdout.trim());
    this.matcherAddr = this.matcherKp.publicKey();
    this.srcAddr = await this.addr(this.ch.sourceForSimulation);
  }
  override async settleBatch(_slot: string, fills: Fill[]): Promise<InvokeResult> {
    await this.init();
    const startedAt = Date.now();
    try {
      // 1. simulate with a DIFFERENT source so the matcher authorization comes back as an address credential we can sign
      const acct = await this.server.getAccount(this.srcAddr!);
      const tx = new TransactionBuilder(new Account(this.srcAddr!, acct.sequenceNumber()), {
        fee: '100',
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(
          new Contract(this.ch.contractId).call(
            'settle_batch',
            new Address(this.matcherAddr!).toScVal(),
            batchSc(fills),
          ),
        )
        .setTimeout(30)
        .build();
      const sim = await this.server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(sim)) {
        const m = /Error\(Contract, #(\d+)\)/.exec(sim.error);
        throw new ContractError(
          m ? Number(m[1]) : null,
          m ? contractName(Number(m[1])) : 'SimulationFailed',
          `simulation: ${sim.error.slice(0, 200)}`,
        );
      }
      const op = rpc.assembleTransaction(tx, sim).build().operations[0] as Operation.InvokeHostFunction;
      // 2. sign each authorization entry with the matcher key (valid for ~2 minutes of ledgers)
      const latest = (await this.server.getLatestLedger()).sequence;
      const auth = await Promise.all(
        (op.auth ?? []).map((e) => authorizeEntry(e, this.matcherKp!, latest + 25, Networks.TESTNET)),
      );
      // 3. the service picks a channel account, builds, simulates, fee-bumps and submits
      this.stats.submitted++;
      const r = await this.client.submitSorobanTransaction({
        func: op.func.toXDR('base64'),
        auth: auth.map((a) => a.toXDR('base64')),
      });
      const endedAt = Date.now();
      return { out: JSON.stringify(r), txHash: r.hash ?? null, ms: endedAt - startedAt, startedAt, endedAt };
    } catch (e) {
      if (e instanceof ContractError) {
        this.stats.rejected++;
        throw e;
      }
      if (e instanceof PluginExecutionError) {
        const code = e.errorDetails?.code;
        const msg = `${e.message} ${JSON.stringify(e.errorDetails?.details ?? '')}`;
        const m = /Error\(Contract, #(\d+)\)/.exec(msg);
        if (m && code === 'SIMULATION_FAILED') {
          this.stats.rejected++;
          throw new ContractError(Number(m[1]), contractName(Number(m[1])), `relayer: ${redact(msg).slice(0, 200)}`);
        }
        if (code === 'POOL_CAPACITY') this.stats.poolCapacity++;
        else this.stats.rejected++;
        // the relayer REFUSED before submitting (budget, pool, params, simulation) => provably not sent; ONCHAIN_FAILED/other => it may have reached the network
        const notSent = [
          'FEE_LIMIT_EXCEEDED',
          'POOL_CAPACITY',
          'INVALID_PARAMS',
          'INVALID_XDR',
          'SIMULATION_FAILED',
          'INVALID_TIME_BOUNDS',
        ].includes(String(code));
        throw new SubmissionError(
          `Channels:${code ?? 'ERR'}`,
          `relayer: ${redact(msg).slice(0, 200)}`,
          notSent ? 'not-submitted' : 'unknown',
          startedAt,
        );
      }
      if (e instanceof PluginTransportError) {
        this.stats.transport++;
        const refused = /ECONNREFUSED|ENOTFOUND|connect ECONN/i.test(String(e.message));
        throw new SubmissionError(
          'Channels:Transport',
          `relayer transport: ${redact(e.message).slice(0, 200)}`,
          refused ? 'not-submitted' : 'unknown',
          startedAt,
        );
      }
      throw new SubmissionError('Channels:Client', redact(e).slice(0, 200), 'not-submitted', startedAt);
    }
  }
  /** Fast authoritative read through the SDK (the CLI path costs a process spawn per probe). */
  private reader?: SdkTransport;
  override async fillUsed(fillId: string): Promise<boolean> {
    this.reader ??= new SdkTransport({
      configDir: this.ch.configDir,
      contractId: this.ch.contractId,
      readSource: this.ch.sourceForSimulation,
      rpcUrl: this.ch.rpcUrl,
    });
    return this.reader.fillUsed(fillId);
  }
  override readonly name: string = 'self-hosted-oz-channels';
}
import { PM_ERRORS } from './stellarCli.js';
const contractName = (n: number) => PM_ERRORS[n] ?? `Contract#${n}`;
