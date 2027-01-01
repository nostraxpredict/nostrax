import { COLLATERAL_ASSET, normText, type AdapterOutput, type CategoryAdapter } from './types.js';
import { iso, type MarketSpec, type RejectedMarket } from '../market/model.js';
import type { ProviderCategory } from '../provider/schemas.js';

/** Supported series. 5-minute series are normalized but activation is a separate, policy-controlled decision. */
export const CRYPTO_SERIES = {
  'btc-updown-15m': { asset: 'BTC', intervalSeconds: 900, symbol: 'BTCUSDT' },
  'btc-updown-5m': { asset: 'BTC', intervalSeconds: 300, symbol: 'BTCUSDT' },
  'eth-updown-15m': { asset: 'ETH', intervalSeconds: 900, symbol: 'ETHUSDT' },
  'eth-updown-5m': { asset: 'ETH', intervalSeconds: 300, symbol: 'ETHUSDT' },
} as const;
export type CryptoSeriesSlug = keyof typeof CRYPTO_SERIES;

export const TIE_FLAG = 'TIE_RULE_CONFLICT:market-text-says-50-50;provider-docs-say-Up';

export const cryptoAdapter: CategoryAdapter = {
  id: 'crypto-updown',
  supports: (c) => c.marketVariant === 'CRYPTO_UP_DOWN',
  normalize(cat: ProviderCategory): AdapterOutput {
    const rejected: RejectedMarket[] = [];
    const reject = (reason: string, marketId = String(cat.id)) =>
      rejected.push({ providerMarketId: marketId, providerCategorySlug: cat.slug, reason });

    const series = (cat.seriesSlug ?? '') as CryptoSeriesSlug;
    const cfg = CRYPTO_SERIES[series];
    if (!cfg) {
      reject(`unsupported series '${cat.seriesSlug}'`);
      return { specs: [], rejected };
    }
    if (cat.resolutionProvider !== 'CHAINLINK') {
      reject(`unsupported resolution provider '${cat.resolutionProvider}'`);
      return { specs: [], rejected };
    }
    if (cat.isNegRisk) {
      reject('negative-risk category not supported');
      return { specs: [], rejected };
    }

    const slugM = /^(btc|eth)-updown-(5m|15m)-(\d{10})$/.exec(cat.slug);
    if (!slugM || `${slugM[1]}-updown-${slugM[2]}` !== series) {
      reject(`category slug '${cat.slug}' does not match series '${series}'`);
      return { specs: [], rejected };
    }

    const start = new Date(cat.startsAt),
      end = new Date(cat.endsAt);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
      reject('invalid startsAt/endsAt');
      return { specs: [], rejected };
    }
    if (start.getTime() !== Number(slugM[3]) * 1000) {
      reject('slug epoch does not equal startsAt');
      return { specs: [], rejected };
    }
    if ((end.getTime() - start.getTime()) / 1000 !== cfg.intervalSeconds) {
      reject(`window length != ${cfg.intervalSeconds}s`);
      return { specs: [], rejected };
    }

    const vd =
      (cat.variantDetails as { crypto?: Record<string, unknown> } | null | undefined)?.crypto ??
      (cat.variantData as Record<string, unknown> | null | undefined);
    const feedId = vd?.['priceFeedId'],
      feedProvider = vd?.['priceFeedProvider'],
      feedSymbol = vd?.['priceFeedSymbol'];
    if (typeof feedId !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(feedId)) {
      reject('missing/invalid priceFeedId');
      return { specs: [], rejected };
    }
    if (feedProvider !== 'CHAINLINK') {
      reject(`price feed provider '${String(feedProvider)}' != CHAINLINK`);
      return { specs: [], rejected };
    }
    if (feedSymbol !== cfg.symbol) {
      reject(`feed symbol '${String(feedSymbol)}' != ${cfg.symbol}`);
      return { specs: [], rejected };
    }

    if (cat.markets.length !== 1) {
      reject(`expected exactly 1 market, got ${cat.markets.length}`);
      return { specs: [], rejected };
    }
    const m = cat.markets[0]!;
    const mid = String(m.id);
    const o = [...m.outcomes].sort((a, b) => a.indexSet - b.indexSet);
    if (
      o.length !== 2 ||
      o[0]!.indexSet !== 1 ||
      o[1]!.indexSet !== 2 ||
      o[0]!.name !== 'Up' ||
      o[1]!.name !== 'Down'
    ) {
      reject('outcomes must be exactly Up(indexSet 1), Down(indexSet 2)', mid);
      return { specs: [], rejected };
    }
    const rules = normText(m.description ?? cat.description);
    if (!/chainlink/i.test(rules) || !/(greater|higher)/i.test(rules)) {
      reject('rules text lacks Chainlink source / comparison semantics', mid);
      return { specs: [], rejected };
    }

    const flags: string[] = [];
    if (/exactly equal[^.]*50-50/i.test(rules)) flags.push(TIE_FLAG);
    else if (!/equal/i.test(rules)) {
      reject('rules text does not state tie handling', mid);
      return { specs: [], rejected };
    }

    const opensAt = iso(cat.publishedAt ?? cat.createdAt ?? cat.startsAt);
    const spec: MarketSpec = {
      specVersion: 1,
      provider: 'predict.fun',
      providerMarketId: mid,
      providerCategoryId: String(cat.id),
      providerCategorySlug: cat.slug,
      category: 'CRYPTO',
      marketType: 'CRYPTO_UP_DOWN',
      question: m.question,
      rulesText: rules,
      outcomes: o.map((x, i) => ({
        index: i,
        label: x.name,
        providerOutcomeId: x.onChainId ?? undefined,
        ref: { indexSet: x.indexSet },
      })),
      voidPayout: [500_000, 500_000],
      timing: {
        publishedAt: cat.publishedAt ? iso(cat.publishedAt) : undefined,
        opensAt,
        // Policy: no trading once the observation window opens (start price becomes public). Enforced on-chain.
        tradingCutoff: iso(start),
        observationStart: iso(start),
        observationEnd: iso(end),
      },
      resolutionSource: {
        provider: 'CHAINLINK',
        config: { feedId, feedSymbol, stream: 'topofbook-mid', providerResolver: 'ChainlinkUpDownOracle' },
      },
      collateral: { asset: COLLATERAL_ASSET },
      details: {
        asset: cfg.asset,
        series,
        intervalSeconds: cfg.intervalSeconds,
        priceSemantics: {
          start: 'stream mid price at observationStart',
          end: 'stream mid price at observationEnd',
          comparison: 'end >= start => Up per provider docs; end < start => Down',
        },
        tie: { marketTextSays: 'SPLIT_50_50', providerDocsSay: 'UP', handling: 'MANUAL_REVIEW_NEVER_AUTO_RESOLVE' },
        providerRefs: { conditionId: m.conditionId, oracleQuestionId: m.oracleQuestionId ?? null },
      },
      ruleFlags: flags,
    };
    return { specs: [spec], rejected };
  },
};
