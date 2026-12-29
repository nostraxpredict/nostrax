import type { MarketSpec, RejectedMarket } from '../market/model.js';
import type { ProviderCategory } from '../provider/schemas.js';

export interface AdapterOutput {
  specs: MarketSpec[];
  rejected: RejectedMarket[];
}

/** A category adapter turns one provider category into zero or more immutable market specs. Pure and deterministic. */
export interface CategoryAdapter {
  readonly id: string;
  supports(cat: ProviderCategory): boolean;
  normalize(cat: ProviderCategory): AdapterOutput;
}

export const COLLATERAL_ASSET = 'TESTUSDC';

export function normText(s: string): string {
  return s.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}
