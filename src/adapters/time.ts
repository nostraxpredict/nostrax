const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

/** Offset (ms) of America/New_York from UTC at the given instant. */
function nyOffsetMs(utcMs: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(utcMs));
  const g = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const asUtc = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second'));
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** Convert a wall-clock Eastern time to a UTC ISO string (DST-aware). */
export function easternToUtcIso(y: number, mo: number, d: number, h24: number, mi: number): string {
  const naive = Date.UTC(y, mo, d, h24, mi, 0);
  let guess = naive - nyOffsetMs(naive);
  guess = naive - nyOffsetMs(guess);
  return new Date(guess).toISOString();
}

/** Parses e.g. "Monday, December 21, 2026, 11:59 PM ET" anywhere in the text. Returns null if absent. */
export function parseEasternDateTime(text: string): { iso: string; matched: string } | null {
  const re = /(?:[A-Za-z]+day,\s+)?([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4}),?\s+(?:at\s+)?(\d{1,2}):(\d{2})\s*(AM|PM)\s+ET/i;
  const m = re.exec(text);
  if (!m) return null;
  const mo = MONTHS.indexOf(m[1]!.toLowerCase());
  if (mo < 0) return null;
  let h = Number(m[4]);
  if (h < 1 || h > 12) return null;
  h = (h % 12) + (m[6]!.toUpperCase() === 'PM' ? 12 : 0);
  return { iso: easternToUtcIso(Number(m[3]), mo, Number(m[2]), h, Number(m[5])), matched: m[0] };
}
