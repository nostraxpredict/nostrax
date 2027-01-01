// Opens a real Stellar Testnet account for a new user and brings it to "ready to trade", with every network cost paid by us. The user's wallet signs only transaction HASHES; this server never sees a wallet key.
// The state is always read from the chain, so an interrupted sign-up continues where it stopped. The test dollars are given in the same atomic transaction as the trustline: it can only happen once per account.
import { createHash } from 'node:crypto';
import {
  Account,
  Address,
  Asset,
  Contract,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';
import type { BetaAccount, BetaDb } from './db.js';
import type { Move, Prepared } from './funds.js';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export interface OnboardCfg {
  server: rpc.Server;
  contractId: string;
  asset: { code: string; issuer: string };
  /** pays all fees and opens accounts */
  sponsor: Keypair;
  /** holds the test dollars */
  faucet: Keypair;
  grantUnits: bigint;
}
/** The wallet signs this once: "this wallet and this trading key belong to this login". Stops anybody from registering another person's address. */
export const bindHash = (network: string, userId: string, address: string, tradingKey: string): Buffer =>
  createHash('sha256').update(`Nostrax account link v1|${network}|${userId}|${address}|${tradingKey}`).digest();
export function bindOk(network: string, userId: string, address: string, tradingKey: string, sigHex: string): boolean {
  try {
    return (
      /^[0-9a-f]{64}$/.test(tradingKey) &&
      /^[0-9a-f]{128}$/.test(sigHex) &&
      Keypair.fromPublicKey(address).verify(bindHash(network, userId, address, tradingKey), Buffer.from(sigHex, 'hex'))
    );
  } catch {
    return false;
  }
}
export type Step = { done: true } | { done: false; step: 'FUND' | 'DEPOSIT'; sign: { id: string; hash: string }[] };
/** A wallet may be older than this contract (same login, earlier version of the beta): it already trusts the test dollar but never got money here. `funded` = the gift of this contract was sent. */
export const giftDue = (wallet: bigint | null, funded: boolean): boolean =>
  wallet === null || (wallet === 0n && !funded);
interface Pend {
  id: string;
  tx: Transaction;
  hash: Buffer;
  fund: boolean;
}
export class Onboarder {
  private pend = new Map<number, { at: number; items: Pend[] }>();
  private busy = new Set<number>();
  private q: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly c: OnboardCfg,
    private readonly db: BetaDb,
  ) {}
  private async account(a: string): Promise<Account | null> {
    try {
      return await this.c.server.getAccount(a);
    } catch (e) {
      if (/not found/i.test(String((e as Error).message))) return null;
      throw e;
    }
  }
  /** wallet balance of the test dollar; null = no trustline yet */
  async walletBalance(a: string): Promise<bigint | null> {
    const k = xdr.LedgerKey.trustline(
      new xdr.LedgerKeyTrustLine({
        accountId: Keypair.fromPublicKey(a).xdrAccountId(),
        asset: new Asset(this.c.asset.code, this.c.asset.issuer).toTrustLineXDRObject(),
      }),
    );
    const r = await this.c.server.getLedgerEntries(k);
    const e = r.entries[0];
    return e && e.val.type === 'trustline' ? BigInt(e.val.trustLine.balance.toString()) : null;
  }
  async chainKey(a: string): Promise<string | null> {
    const k = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(this.c.contractId).toScAddress(),
        key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('TradingKey'), new Address(a).toScVal()]),
        durability: xdr.ContractDataDurability.persistent,
      }),
    );
    const e = (await this.c.server.getLedgerEntries(k)).entries[0];
    return e && e.val.type === 'contractData'
      ? Buffer.from(scValToNative(e.val.contractData.val) as Uint8Array).toString('hex')
      : null;
  }
  /** submits and waits. 'failed' = certainly not executed; an unknown outcome throws */
  private async send(tx: Parameters<rpc.Server['sendTransaction']>[0]): Promise<'ok' | 'failed'> {
    let r = await this.c.server.sendTransaction(tx);
    for (let i = 0; r.status === 'TRY_AGAIN_LATER' && i < 5; i++) {
      await sleep(2000);
      r = await this.c.server.sendTransaction(tx);
    }
    if (r.status === 'ERROR') return 'failed';
    if (r.status === 'TRY_AGAIN_LATER') return 'failed';
    for (let i = 0; i < 75; i++) {
      await sleep(1000);
      const g = await this.c.server.getTransaction(r.hash).catch(() => null);
      if (g?.status === 'SUCCESS') return 'ok';
      if (g?.status === 'FAILED') return 'failed';
    }
    throw new Error('the network has not answered yet');
  }
  private bump(tx: Transaction) {
    const b = TransactionBuilder.buildFeeBumpTransaction(
      this.c.sponsor,
      String(Math.max(10_000, Math.ceil(Number(tx.fee) * 1.1))),
      tx,
      Networks.TESTNET,
    );
    b.sign(this.c.sponsor);
    return b;
  }
  // ---- moving dollars later (src/beta/funds.ts)
  /** the announced withdrawal of this account on the contract */
  async request(a: string): Promise<{ amount: bigint; readyS: number } | null> {
    const k = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(this.c.contractId).toScAddress(),
        key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('WReq'), new Address(a).toScVal()]),
        durability: xdr.ContractDataDurability.persistent,
      }),
    );
    const e = (await this.c.server.getLedgerEntries(k)).entries[0];
    if (!e || e.val.type !== 'contractData') return null;
    const v = scValToNative(e.val.contractData.val) as [bigint, bigint];
    return { amount: BigInt(v[0]), readyS: Number(v[1]) };
  }
  async prepare(a: string, move: Move, amount: bigint): Promise<Prepared> {
    const me = new Address(a).toScVal(),
      n = nativeToScVal(amount, { type: 'i128' }),
      [fn, args] =
        move === 'DEPOSIT'
          ? (['deposit', [me, n]] as const)
          : move === 'WITHDRAW'
            ? (['request_withdraw', [me, n]] as const)
            : ([move === 'FINISH' ? 'execute_withdraw' : 'cancel_withdraw', [me]] as const);
    const S = 90,
      validUntilMs = (Math.floor(Date.now() / 1000) + S) * 1000;
    let tx: Transaction;
    for (let i = 0; ; i++) {
      try {
        tx = (await this.c.server.prepareTransaction(
          new TransactionBuilder(await this.c.server.getAccount(a), {
            fee: '10000',
            networkPassphrase: Networks.TESTNET,
            timebounds: { minTime: 0, maxTime: validUntilMs / 1000 },
          })
            .addOperation(new Contract(this.c.contractId).call(fn, ...args))
            .build(),
        )) as Transaction;
        break;
      } catch (e) {
        if (move !== 'FINISH' || i >= 5) throw e;
        await sleep(2000); /* the clock of the network runs a few seconds behind ours */
      }
    }
    const kp = Keypair.fromPublicKey(a);
    return {
      hash: Buffer.from(tx.hash()),
      validUntilMs,
      send: async (sig) => {
        tx.addDecoratedSignature(new xdr.DecoratedSignature({ hint: kp.signatureHint(), signature: sig }));
        return this.send(this.bump(tx));
      },
    };
  }
  /** opens the account itself (needs no signature of the user); one at a time because all use the sponsor's sequence number */
  private open(address: string): Promise<void> {
    const run = async () => {
      if (await this.account(address)) return;
      const tx = new TransactionBuilder(await this.c.server.getAccount(this.c.sponsor.publicKey()), {
        fee: '10000',
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(Operation.createAccount({ destination: address, startingBalance: '3' }))
        .setTimeout(60)
        .build();
      tx.sign(this.c.sponsor);
      if ((await this.send(tx)) !== 'ok' && !(await this.account(address)))
        throw new Error('the account could not be opened, please try again');
    };
    const p = this.q.then(run, run);
    this.q = p.catch(() => undefined);
    return p;
  }
  /** At the start of the server: accounts marked ready that never received or traded anything go back to the setup, which then pays the gift. */
  async reopenEmpty(balance: (a: string) => Promise<bigint>): Promise<number> {
    let n = 0;
    for (const a of await this.db.readyWithoutTrades())
      if ((await balance(a.address)) === 0n && (await this.walletBalance(a.address)) === 0n) {
        await this.db.reopen(a.userId);
        n++;
      }
    return n;
  }
  /** What the user has to sign next. */
  async next(a: BetaAccount): Promise<Step> {
    if (a.ready) return { done: true };
    let acc = await this.account(a.address);
    if (!acc) {
      await this.open(a.address);
      acc = await this.account(a.address);
      if (!acc) throw new Error('the account is not visible yet, please try again');
    }
    const [wallet, key] = await Promise.all([this.walletBalance(a.address), this.chainKey(a.address)]);
    const items: Pend[] = [];
    let seq = acc.sequenceNumber();
    const build = () => {
      const b = new TransactionBuilder(new Account(a.address, seq), {
        fee: '10000',
        networkPassphrase: Networks.TESTNET,
      });
      seq = (BigInt(seq) + 1n).toString();
      return b;
    };
    const add = (id: string, tx: Transaction, fund = false) =>
      items.push({ id, tx, hash: Buffer.from(tx.hash()), fund });
    if (giftDue(wallet, a.funded)) {
      const asset = new Asset(this.c.asset.code, this.c.asset.issuer),
        g = this.c.grantUnits;
      const b = build();
      if (wallet === null) b.addOperation(Operation.changeTrust({ asset }));
      const tx = b
        .addOperation(
          Operation.payment({
            source: this.c.faucet.publicKey(),
            destination: a.address,
            asset,
            amount: `${g / 10_000_000n}.${(g % 10_000_000n).toString().padStart(7, '0')}`,
          }),
        )
        .setTimeout(300)
        .build();
      tx.sign(this.c.faucet);
      add('fund', tx, true);
    }
    if (key !== a.tradingKey)
      add(
        'key',
        (await this.c.server.prepareTransaction(
          build()
            .addOperation(
              new Contract(this.c.contractId).call(
                'register_key',
                new Address(a.address).toScVal(),
                xdr.ScVal.scvBytes(Buffer.from(a.tradingKey, 'hex')),
              ),
            )
            .setTimeout(300)
            .build(),
        )) as Transaction,
      );
    let step: 'FUND' | 'DEPOSIT' = 'FUND';
    if (!items.length) {
      if (wallet! > 0n) {
        step = 'DEPOSIT';
        add(
          'deposit',
          (await this.c.server.prepareTransaction(
            build()
              .addOperation(
                new Contract(this.c.contractId).call(
                  'deposit',
                  new Address(a.address).toScVal(),
                  nativeToScVal(wallet!, { type: 'i128' }),
                ),
              )
              .setTimeout(300)
              .build(),
          )) as Transaction,
        );
      } else {
        await this.db.setReady(a.userId);
        this.pend.delete(a.userId);
        return { done: true };
      }
    }
    if (this.pend.size > 5000) for (const [k, v] of this.pend) if (Date.now() - v.at > 300_000) this.pend.delete(k);
    this.pend.set(a.userId, { at: Date.now(), items });
    return { done: false, step, sign: items.map((i) => ({ id: i.id, hash: i.hash.toString('hex') })) };
  }
  /** Takes the signatures for the last `next()`, submits in order and says what is next. */
  async sign(a: BetaAccount, sigs: Record<string, string>): Promise<Step> {
    if (this.busy.has(a.userId)) throw new Error('still working on the previous step');
    const p = this.pend.get(a.userId);
    if (!p) return this.next(a);
    this.busy.add(a.userId);
    try {
      const kp = Keypair.fromPublicKey(a.address);
      for (const i of p.items) {
        const s = sigs[i.id];
        if (!s || !/^[0-9a-f]{128}$/.test(s) || !kp.verify(i.hash, Buffer.from(s, 'hex')))
          throw new Error('the wallet signature is not valid');
      }
      this.pend.delete(a.userId);
      for (const i of p.items) {
        i.tx.addDecoratedSignature(
          new xdr.DecoratedSignature({ hint: kp.signatureHint(), signature: Buffer.from(sigs[i.id]!, 'hex') }),
        );
        if (i.fund) await this.db.setFunded(a.userId);
        if ((await this.send(this.bump(i.tx))) === 'failed') {
          if (i.fund) await this.db.clearFunded(a.userId);
          break;
        }
      } // whatever did not happen is found again by next()
      return await this.next((await this.db.account(a.userId))!);
    } finally {
      this.busy.delete(a.userId);
    }
  }
}
