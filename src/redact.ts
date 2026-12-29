/** Secret redaction. Every log line and error message must pass through redact(). */
const SECRET_ENV = ['PREDICT_API_KEY', 'DATABASE_URL', 'PM_RPC_URL', 'CHANNELS_API_KEY', 'TELEGRAM_BOT_TOKEN'];

export function redact(input: unknown): string {
  let s = typeof input === 'string' ? input : safeStringify(input);
  for (const name of SECRET_ENV) {
    const v = process.env[name];
    if (v && v.length >= 6) s = s.split(v).join(`[REDACTED:${name}]`);
  }
  // header-looking and URL-credential patterns, in case the secret is not in env
  s = s.replace(/(x-api-key["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[REDACTED]');
  s = s.replace(/(authorization["']?\s*[:=]\s*["']?(?:bearer\s+)?)[^\s"',}]+/gi, '$1[REDACTED]');
  s = s.replace(/(https?:\/\/[^\s"'/]*alchemy\.com\/v\d+\/)[A-Za-z0-9_-]+/gi, '$1[REDACTED]'); // provider keys embedded in RPC URLs
  s = s.replace(/\bbot\d{6,}:[A-Za-z0-9_-]{20,}/g, 'bot[REDACTED]');
  s = s.replace(/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+@/gi, '$1[REDACTED]@');
  return s;
}

function safeStringify(v: unknown): string {
  try {
    return v instanceof Error ? `${v.name}: ${v.message}` : JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export function log(level: 'info' | 'warn' | 'error', msg: string, extra?: unknown): void {
  const line = `${new Date().toISOString()} ${level} ${msg}${extra === undefined ? '' : ' ' + safeStringify(extra)}`;
  (level === 'error' ? console.error : console.log)(redact(line));
}
