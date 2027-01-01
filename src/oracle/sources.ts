// Read-only price sources for up/down markets (D-080): Binance public market data (no key) and the Reflector oracle on Stellar.
import {
  Account,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { makeBattleProof, type BattleProof } from './battle.js';
import {
  makeProof,
  parseWindow,
  RULE,
  WINDOW,
  type Asset,
  type AvgPoint,
  type PricePoint,
  type Proof,
} from './proof.js';
export const BINANCE_URL = 'https://data-api.binance.vision';
export const SYMBOL: Record<Asset, string> = { BTC: 'BTCUSDT', ETH: 'ETHUSDT', XLM: 'XLMUSDT', SOL: 'SOLUSDT' };
/** Reflector feeds that answered BTC prices on 2026-12-24 (5-minute resolution). Contract ids are configuration: re-verify against reflector.network before Mainnet use. */
export const REFLECTOR = {
  mainnet: {
    rpc: 'https://mainnet.sorobanrpc.com',
    passphrase: Networks.PUBLIC,
    contract: 'CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN',
  },
  testnet: {
    rpc: 'https://soroban-testnet.stellar.org',
    passphrase: Networks.TESTNET,
    contract: 'CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63',
  },
} as const;
const retry = async <T>(f: () => Promise<T>, n = 4): Promise<T> => {
  for (let k = 0; ; k++) {
    try {
      return await f();
    } catch (e) {
      if (k >= n - 1) throw e;
      await new Promise((r) => setTimeout(r, 400 * 2 ** k));
    }
  }
};
/** One-second closes for DISPLAY (charts of past rounds); results never use this. */
export async function binanceCloses(
  asset: Asset,
  fromS: number,
  toS: number,
  base = BINANCE_URL,
): Promise<Map<number, number>> {
  const r = await fetch(
    `${base}/api/v3/klines?symbol=${SYMBOL[asset]}&interval=1s&startTime=${fromS * 1000}&endTime=${toS * 1000 - 1}&limit=1000`,
    { signal: AbortSignal.timeout(8000) },
  );
  if (!r.ok) throw new Error(`Binance HTTP ${r.status}`);
  return new Map(
    ((await r.json()) as [number, string, string, string, string][]).map((k) => [
      Math.floor(k[0] / 1000),
      Number(k[4]),
    ]),
  );
}
/** Closing prices every five minutes, newest last (up to 1,000 = 3.5 days). Only for the market maker's idea of how much a price moves. */
export async function binanceHistory(asset: Asset, base = BINANCE_URL): Promise<number[]> {
  const r = await fetch(`${base}/api/v3/klines?symbol=${SYMBOL[asset]}&interval=5m&limit=1000`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) throw new Error(`Binance HTTP ${r.status}`);
  return ((await r.json()) as unknown[][]).map((k) => Number(k[4])).filter((x) => x > 0);
}
export async function binanceAverage(asset: Asset, atS: number, base = BINANCE_URL): Promise<AvgPoint> {
  if (atS * 1000 + 1500 > Date.now()) throw new Error('that window is not finished yet');
  return retry(async () => {
    const r = await fetch(
      `${base}/api/v3/klines?symbol=${SYMBOL[asset]}&interval=1s&startTime=${(atS - WINDOW) * 1000}&endTime=${atS * 1000 - 1}&limit=${WINDOW}`,
      { signal: AbortSignal.timeout(8000) },
    );
    if (!r.ok) throw new Error(`Binance HTTP ${r.status}`);
    return parseWindow(await r.text(), atS);
  });
}
export async function reflectorPrices(
  asset: Asset,
  atS: number[],
  network: 'mainnet' | 'testnet',
): Promise<{ points: (PricePoint | null)[]; ledger: number }> {
  const c = REFLECTOR[network],
    s = new rpc.Server(network === 'testnet' ? (process.env['PM_RPC_URL'] ?? c.rpc) : c.rpc, { timeout: 10_000 });
  let ledger = 0;
  const call = (fn: string, ...args: xdr.ScVal[]) =>
    retry(async () => {
      const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), '1'), {
        fee: '100',
        networkPassphrase: c.passphrase,
      })
        .addOperation(new Contract(c.contract).call(fn, ...args))
        .setTimeout(60)
        .build();
      const r = await s.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(r)) throw new Error(`Reflector ${fn}: ${r.error.slice(0, 100)}`);
      ledger = Math.max(ledger, r.latestLedger);
      return scValToNative((r as rpc.Api.SimulateTransactionSuccessResponse).result!.retval) as unknown;
    });
  const dec = Number(await call('decimals'));
  if (!Number.isInteger(dec) || dec < 8 || dec > 18) throw new Error(`unexpected Reflector decimals ${dec}`);
  const div = 10n ** BigInt(dec - 8);
  const sym = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Other'), xdr.ScVal.scvSymbol(asset)]);
  const points: (PricePoint | null)[] = [];
  for (const t of atS) {
    const p = (await call('price', sym, nativeToScVal(BigInt(t), { type: 'u64' }))) as
      { price: bigint; timestamp: bigint } | null | undefined;
    points.push(p ? { atS: Number(p.timestamp), e8: (p.price / div).toString() } : null);
  }
  return { points, ledger };
}
export const DEFAULT_TOLERANCE_BPS = 50;
/** Crypto Battles: the proof of one BTC against SOL round. Same rules as proveRound: no Reflector answer = HOLD, no Binance answer = error. */
export async function proveBattle(
  startS: number,
  endS: number,
  o: { network?: 'mainnet' | 'testnet'; toleranceBps?: number } = {},
): Promise<BattleProof> {
  if (startS % 300 !== 0 || endS % 300 !== 0)
    throw new Error('rounds must start and end on a 5-minute mark (Reflector resolution)');
  const network = o.network ?? 'testnet';
  const [bs, be, ss, se] = await Promise.all([
    binanceAverage('BTC', startS),
    binanceAverage('BTC', endS),
    binanceAverage('SOL', startS),
    binanceAverage('SOL', endS),
  ]);
  const [rb, rs] = await Promise.all([
    reflectorPrices('BTC', [startS, endS], network).catch(() => null),
    reflectorPrices('SOL', [startS, endS], network).catch(() => null),
  ]);
  return makeBattleProof({
    startS,
    endS,
    toleranceBps: o.toleranceBps ?? DEFAULT_TOLERANCE_BPS,
    reflector: {
      network,
      contract: REFLECTOR[network].contract,
      readAtLedger: rb && rs ? Math.min(rb.ledger, rs.ledger) : null,
    },
    legs: {
      BTC: {
        symbol: SYMBOL.BTC,
        rule: RULE,
        start: bs,
        end: be,
        reflectorStart: rb?.points[0] ?? null,
        reflectorEnd: rb?.points[1] ?? null,
      },
      SOL: {
        symbol: SYMBOL.SOL,
        rule: RULE,
        start: ss,
        end: se,
        reflectorStart: rs?.points[0] ?? null,
        reflectorEnd: rs?.points[1] ?? null,
      },
    },
  });
}
/** Collects both sources for one round and builds the proof. A Reflector failure gives a HOLD proof, never a result without the check; a Binance failure throws (there is no result to prove). */
export async function proveRound(
  asset: Asset,
  startS: number,
  endS: number,
  o: { network?: 'mainnet' | 'testnet'; toleranceBps?: number } = {},
): Promise<Proof> {
  if (startS % 300 !== 0 || endS % 300 !== 0)
    throw new Error('rounds must start and end on a 5-minute mark (Reflector resolution)');
  const network = o.network ?? 'testnet';
  const [a, b] = await Promise.all([binanceAverage(asset, startS), binanceAverage(asset, endS)]);
  const r = await reflectorPrices(asset, [startS, endS], network).catch(() => null);
  return makeProof({
    asset,
    startS,
    endS,
    binance: { symbol: SYMBOL[asset], rule: RULE, start: a, end: b },
    reflector: {
      network,
      contract: REFLECTOR[network].contract,
      start: r?.points[0] ?? null,
      end: r?.points[1] ?? null,
      readAtLedger: r?.ledger ?? null,
    },
    toleranceBps: o.toleranceBps ?? DEFAULT_TOLERANCE_BPS,
  });
}
