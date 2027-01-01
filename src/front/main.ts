// Starts the page server. Settings: UPSTREAM (the trading server), PORT, WEB_DIR. No keys.
import { Front } from './server.js';
const upstream = process.env['UPSTREAM'];
if (!upstream) {
  console.error('UPSTREAM is missing');
  process.exit(2);
}
const front = new Front({
  port: Number(process.env['PORT'] ?? 8080),
  webDir: process.env['WEB_DIR'] ?? '/app/web',
  upstream,
  site: process.env['SITE_URL'] ?? '',
  proxied: !!process.env['RAILWAY_ENVIRONMENT'],
});
console.log(`page server ready on port ${await front.listen()}`);
setInterval(() => console.log(`STATUS ${JSON.stringify(front.stats)}`), 300_000);
for (const x of ['SIGTERM', 'SIGINT'] as const) process.on(x, () => void front.close().then(() => process.exit(0)));
