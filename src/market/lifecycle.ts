export const STATUSES = [
  'DRAFT',
  'VALIDATED',
  'OPEN',
  'CLOSED',
  'AWAITING_RESOLUTION',
  'DISPUTED',
  'RESOLVED',
  'VOID',
  'CANCELLED',
] as const;
export type MarketStatus = (typeof STATUSES)[number];

/** Explicit allow-list. Anything not listed is rejected. RESOLVED, VOID and CANCELLED are terminal. */
const ALLOWED: Record<MarketStatus, readonly MarketStatus[]> = {
  DRAFT: ['VALIDATED', 'CANCELLED'],
  VALIDATED: ['OPEN', 'CANCELLED'],
  OPEN: ['CLOSED', 'CANCELLED'],
  CLOSED: ['AWAITING_RESOLUTION', 'VOID'],
  AWAITING_RESOLUTION: ['RESOLVED', 'DISPUTED', 'VOID'],
  DISPUTED: ['AWAITING_RESOLUTION', 'RESOLVED', 'VOID'],
  RESOLVED: [],
  VOID: [],
  CANCELLED: [],
};

export const TERMINAL: readonly MarketStatus[] = ['RESOLVED', 'VOID', 'CANCELLED'];

export function canTransition(from: MarketStatus, to: MarketStatus): boolean {
  return ALLOWED[from].includes(to);
}

export class IllegalTransition extends Error {
  constructor(
    readonly from: MarketStatus,
    readonly to: MarketStatus,
  ) {
    super(`illegal market transition ${from} -> ${to}`);
  }
}

export function assertTransition(from: MarketStatus, to: MarketStatus): void {
  if (!canTransition(from, to)) throw new IllegalTransition(from, to);
}
