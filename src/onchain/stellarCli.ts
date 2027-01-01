import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { redact } from '../redact.js';
const run = promisify(execFile);

export interface CliCfg {
  configDir: string;
  contractId: string;
  network: string;
  source: string;
}
export type Arg = string | number | bigint | boolean | number[] | object;
const jsonArg = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

/** Contract errors we know by number (pm_market v2). */
export const PM_ERRORS: Record<number, string> = {
  1: 'AlreadyInitialized',
  2: 'NotInitialized',
  3: 'MarketExists',
  4: 'UnknownMarket',
  5: 'BadTiming',
  6: 'BadAmount',
  7: 'InsufficientBalance',
  8: 'InsufficientShares',
  9: 'NotActive',
  10: 'TradingClosed',
  11: 'TooEarly',
  12: 'BadPayout',
  13: 'NotFinalized',
  14: 'NothingToRedeem',
  15: 'BadOutcome',
  16: 'DuplicateMetadata',
  17: 'NoPendingChange',
  18: 'TimelockActive',
  19: 'NotPendingAdmin',
  20: 'NoTradingKey',
  21: 'KeyTaken',
  22: 'OrderExpired',
  23: 'OrderCancelled',
  24: 'Overfill',
  25: 'AlreadySettled',
  26: 'PriceLimit',
  27: 'SelfTrade',
  28: 'BadOrder',
  29: 'NotSubmitter',
  30: 'BadBatch',
  31: 'FeeCap',
  32: 'BadFee',
  33: 'NoFees',
  34: 'NotReserved',
  35: 'AlreadyReserved',
  36: 'ReserveShort',
  37: 'NotReleasable',
  38: 'TooManyFills',
};

export class ContractError extends Error {
  constructor(
    readonly code: number | null,
    readonly name2: string,
    msg: string,
  ) {
    super(redact(msg));
  }
}

/** One in-flight transaction per source account (Stellar sequence numbers are per account). */
const locks = new Map<string, Promise<unknown>>();
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(
    key,
    next.catch(() => undefined),
  );
  return next;
}

export interface InvokeResult {
  out: string;
  txHash: string | null;
  ms: number;
  startedAt: number;
  endedAt: number;
}

/** Invokes a contract function through the stellar CLI (no shell; argv array). `send:false` is a read-only simulation. */
export async function invoke(
  cfg: CliCfg,
  fn: string,
  args: Record<string, Arg>,
  opts: { send?: boolean; source?: string; build?: boolean } = {},
): Promise<InvokeResult> {
  const source = opts.source ?? cfg.source;
  const send = opts.send !== false;
  const argv = [
    '--config-dir',
    cfg.configDir,
    'contract',
    'invoke',
    '--id',
    cfg.contractId,
    '--source-account',
    source,
    ...(process.env['PM_RPC_URL']
      ? ['--rpc-url', process.env['PM_RPC_URL'], '--network-passphrase', 'Test SDF Network ; September 2015']
      : ['--network', cfg.network]),
    '--send',
    send ? 'yes' : 'no',
    ...(opts.build ? ['--build-only'] : []),
    '--',
    fn,
  ];
  const tmpFiles: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    const j = typeof v === 'object' ? jsonArg(v) : null;
    if (j !== null && j.length > 4000) {
      // Windows limits the command line to ~32 KB: big structured args go through a file
      const dir = process.env['PM_ARG_DIR'] ?? path.join(process.env['TMP'] ?? '.', 'pm-args');
      fs.mkdirSync(dir, { recursive: true });
      const f = path.join(dir, `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
      fs.writeFileSync(f, j);
      tmpFiles.push(f);
      argv.push(`--${k.replace(/_/g, '-')}-file-path`, f);
    } else argv.push(`--${k}`, j ?? String(v));
  }
  const exec = async (attempt = 0): Promise<InvokeResult> => {
    const startedAt = Date.now();
    try {
      const { stdout, stderr } = await run('stellar', argv, { maxBuffer: 10 * 1024 * 1024 });
      const endedAt = Date.now();
      for (const f of tmpFiles)
        try {
          fs.unlinkSync(f);
        } catch {
          /* ignore */
        }
      const m = /\/tx\/([0-9a-f]{64})/.exec(stderr + stdout);
      return { out: stdout.trim(), txHash: m ? m[1]! : null, ms: endedAt - startedAt, startedAt, endedAt };
    } catch (e: any) {
      const text = String(e.stderr ?? e.message);
      // transport hiccup while still SIMULATING (nothing was sent yet, so a retry cannot double-submit)
      if (
        attempt < 4 &&
        /error reading a body|connection (reset|closed)|timed out|request timeout|client error \(Connect\)|preflight queue full|retry later|too many requests|dns error/i.test(
          text,
        ) &&
        !/Sending transaction|Transaction submitted|tx\//i.test(text)
      ) {
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1) ** 2));
        return exec(attempt + 1);
      }
      const c = /Error\(Contract, #(\d+)\)/.exec(text);
      const code = c ? Number(c[1]) : null;
      for (const f of tmpFiles)
        try {
          fs.unlinkSync(f);
        } catch {
          /* ignore */
        }
      throw new ContractError(
        code,
        code ? (PM_ERRORS[code] ?? `Contract#${code}`) : 'CliError',
        `stellar invoke ${fn} failed: ${text.split('\n').filter(Boolean).slice(-2).join(' | ')}`,
      );
    }
  };
  return send ? serial(`${cfg.network}:${source}`, exec) : exec();
}
