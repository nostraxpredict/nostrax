import { invoke, ContractError, type CliCfg, type InvokeResult } from './stellarCli.js';
import type { OnchainParams } from './params.js';

export interface PmCfg {
  configDir: string;
  contractId: string;
  tokenId: string;
  network: string;
  admin: string;
  resolver: string;
}
export interface ChainMarket {
  metadata_hash: string;
  market_type: number;
  cutoff: number;
  resolve_not_before: number;
  void_after: number;
  void_payout: number[];
  status: number;
  payout: number[] | null;
  sets: bigint;
  locked: bigint;
  paid: bigint;
}
export const STATUS = { Active: 1, Resolved: 2, Void: 3 } as const;
const big = (v: unknown) => BigInt(String(v));

/** Thin typed wrapper over the pm_market v2 contract. Reads are simulations; writes are signed by the named identity. */
export class PmChain {
  constructor(readonly cfg: PmCfg) {}
  private c(source?: string): CliCfg {
    return {
      configDir: this.cfg.configDir,
      contractId: this.cfg.contractId,
      network: this.cfg.network,
      source: source ?? this.cfg.admin,
    };
  }
  private tokenCfg(): CliCfg {
    return { ...this.c(), contractId: this.cfg.tokenId };
  }
  addr = async (name: string): Promise<string> => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { stdout } = await promisify(execFile)('stellar', [
      '--config-dir',
      this.cfg.configDir,
      'keys',
      'address',
      name,
    ]);
    return stdout.trim();
  };

  async market(onchainId: string): Promise<ChainMarket | null> {
    try {
      const r = await invoke(this.c(), 'market', { id: onchainId }, { send: false });
      const j = JSON.parse(r.out);
      return {
        ...j,
        status: Number(j.status),
        cutoff: Number(j.cutoff),
        resolve_not_before: Number(j.resolve_not_before),
        void_after: Number(j.void_after),
        void_payout: j.void_payout.map(Number),
        payout: j.payout ? j.payout.map(Number) : null,
        sets: big(j.sets),
        locked: big(j.locked),
        paid: big(j.paid),
      };
    } catch (e) {
      if (e instanceof ContractError && e.name2 === 'UnknownMarket') return null;
      throw e;
    }
  }
  createMarket(p: OnchainParams): Promise<InvokeResult> {
    return invoke(this.c(this.cfg.admin), 'create_market', {
      id: p.id,
      metadata_hash: p.metadataHash,
      market_type: p.marketType,
      cutoff: p.tradingCutoff,
      resolve_not_before: p.resolveNotBefore,
      void_after: p.voidAfter,
      void_payout: p.voidPayout,
    });
  }
  async balance(user: string): Promise<bigint> {
    return big(JSON.parse((await invoke(this.c(), 'balance', { user }, { send: false })).out));
  }
  async shares(id: string, user: string, outcome: 0 | 1): Promise<bigint> {
    return big(JSON.parse((await invoke(this.c(), 'shares', { id, user, outcome }, { send: false })).out));
  }
  async isTrading(id: string): Promise<boolean> {
    return JSON.parse((await invoke(this.c(), 'is_trading', { id }, { send: false })).out) === true;
  }
  async walletBalance(user: string): Promise<bigint> {
    return big(JSON.parse((await invoke(this.tokenCfg(), 'balance', { id: user }, { send: false })).out));
  }
  async contractTokenBalance(): Promise<bigint> {
    return this.walletBalance(this.cfg.contractId);
  }
  deposit(source: string, user: string, amount: bigint) {
    return invoke(this.c(source), 'deposit', { user, amount: amount.toString() });
  }
  withdraw(source: string, user: string, amount: bigint) {
    return invoke(this.c(source), 'withdraw', { user, amount: amount.toString() });
  }
  // v6.1/v6.5 (timelocked, user-only): there is no instant `withdraw` on those contracts
  requestWithdraw(source: string, user: string, amount: bigint) {
    return invoke(this.c(source), 'request_withdraw', { user, amount: amount.toString() });
  }
  executeWithdraw(source: string, user: string) {
    return invoke(this.c(source), 'execute_withdraw', { user });
  }
  cancelWithdraw(source: string, user: string) {
    return invoke(this.c(source), 'cancel_withdraw', { user });
  }
  async withdrawRequest(user: string): Promise<{ amount: bigint; readyAt: number } | null> {
    const r = JSON.parse((await invoke(this.c(this.cfg.admin), 'withdraw_request', { user }, { send: false })).out) as
      [string | number, number | string] | null;
    return r ? { amount: BigInt(r[0]), readyAt: Number(r[1]) } : null;
  }
  split(source: string, user: string, id: string, amount: bigint) {
    return invoke(this.c(source), 'split', { user, id, amount: amount.toString() });
  }
  merge(source: string, user: string, id: string, amount: bigint) {
    return invoke(this.c(source), 'merge', { user, id, amount: amount.toString() });
  }
  transferShares(source: string, from: string, to: string, id: string, outcome: 0 | 1, amount: bigint) {
    return invoke(this.c(source), 'transfer_shares', { from, to, id, outcome, amount: amount.toString() });
  }
  resolve(id: string, payout: number[]) {
    return invoke(this.c(this.cfg.resolver), 'resolve', { id, payout });
  }
  voidByResolver(id: string) {
    return invoke(this.c(this.cfg.resolver), 'void_by_resolver', { id });
  }
  voidExpired(source: string, id: string) {
    return invoke(this.c(source), 'void_expired', { id });
  }
  redeem(source: string, user: string, id: string) {
    return invoke(this.c(source), 'redeem', { user, id });
  }
  bumpUser(source: string, user: string, id: string) {
    return invoke(this.c(source), 'bump_user', { user, id });
  }
  bump(source: string, id: string) {
    return invoke(this.c(source), 'bump_market', { id });
  }
}
export { ContractError };
