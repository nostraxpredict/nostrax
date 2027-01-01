// Delivers the files of the web page. Used by the trading server (beta/http.ts) and by the page server in front of it (front/server.ts).
import fs from 'node:fs';
import path from 'node:path';
import type { ServerResponse } from 'node:http';
import { headOf, robots, sitemap, withHead, type Seo } from './seo.js';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain',
  '.map': 'application/json',
};
/** Answers with a file of `dir` (single-page app: an address without a file ending gets index.html). Returns 0, or the status of a refusal that the caller still has to send. */
export function servePage(
  dir: string | undefined,
  method: string,
  p: string,
  s: ServerResponse,
  seo: Seo = { site: '', markets: () => [] },
): 0 | 400 | 404 {
  const root = dir && fs.existsSync(dir) ? path.resolve(dir) : null;
  if (!root || (method !== 'GET' && method !== 'HEAD')) return 404;
  const text = (status: number, type: string, body: string): 0 => {
    s.writeHead(status, { 'content-type': type, 'cache-control': 'no-cache' });
    s.end(method === 'HEAD' ? undefined : body);
    return 0;
  };
  if (p === '/robots.txt') return text(200, TYPES['.txt']!, robots(seo));
  if (p === '/sitemap.xml' && seo.site) return text(200, 'application/xml', sitemap(seo));
  let f: string;
  try {
    f = path.resolve(root, '.' + decodeURIComponent(p));
  } catch {
    return 400;
  }
  if (f.includes('\0')) return 400;
  if (f !== root && !f.startsWith(root + path.sep)) return 404;
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) {
    if (path.extname(f)) return 404;
    f = path.join(root, 'index.html');
    if (!fs.existsSync(f)) return 404;
    const h = headOf(p, seo.markets());
    return text(h.status, TYPES['.html']!, withHead(fs.readFileSync(f, 'utf8'), p, h, seo));
  }
  s.writeHead(200, {
    'content-type': TYPES[path.extname(f)] ?? 'application/octet-stream',
    'cache-control': /[.-][A-Za-z0-9_-]{8,}\.(js|css|woff2|png|svg|webp)$/.test(f)
      ? 'public, max-age=31536000, immutable'
      : 'no-cache',
  });
  if (method === 'HEAD') s.end();
  else fs.createReadStream(f).pipe(s);
  return 0;
}
