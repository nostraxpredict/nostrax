// What search engines and messengers get: own titles, a list of pages, "not found", and nothing from a private copy.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { headOf, robots, sitemap, withHead, type Seo } from '../../src/beta/seo.js';
const markets: ReturnType<Seo['markets']> = [
    {
      key: 'btc',
      title: 'BTC Up or Down',
      question: 'Will Bitcoin be higher at the end of the round?',
      kind: 'rounds',
      lengthS: 300,
    },
    { key: 'politics-7', title: 'Will "A & B" <win>?', question: 'Will it happen?', kind: 'event' },
  ],
  seo: Seo = { site: 'https://nostrax.fun', markets: () => markets },
  html = fs.readFileSync('web/app/index.html', 'utf8');
const page = (p: string, s = seo) => withHead(html, p, headOf(p, s.markets()), s);
describe('search engines and shared links', () => {
  it('every page and market has its own title, text and address', () => {
    const b = page('/btc');
    expect(b).toContain('<title>BTC Up or Down, 5 minutes · Nostrax</title>');
    expect(b).toContain('<meta property="og:title" content="BTC Up or Down, 5 minutes · Nostrax"');
    expect(b).toContain('A new round every 5 minutes');
    expect(b).toContain('<link rel="canonical" href="https://nostrax.fun/btc" />');
    expect(b).toContain('https://nostrax.fun/preview.png');
    expect(page('/')).toContain('<link rel="canonical" href="https://nostrax.fun/" />');
    const titles = ['/', '/crypto', '/sports', '/politics', '/leaderboard', '/btc', '/politics-7'].map(
      (p) => headOf(p, markets).title,
    );
    expect(new Set(titles).size).toBe(titles.length);
  });
  it('text from outside cannot break out of the page', () => {
    const p = page('/politics-7');
    expect(p).toContain('<title>Will &quot;A &amp; B&quot; &lt;win&gt;? · Nostrax</title>');
    expect(p).not.toContain('<win>');
    const evil = { ...seo, markets: () => [{ key: 'x', title: '$& $1 </title><script>x</script>', question: '' }] };
    expect(page('/x', evil)).not.toContain('<script>x');
    expect(page('/x', evil)).toContain('$&amp; $1');
  });
  it('unknown addresses are "not found"; links to finished markets open but are not listed', () => {
    expect(headOf('/nothing', markets)).toMatchObject({ status: 404, list: false });
    expect(headOf('/wp-admin/x', markets).status).toBe(404);
    expect(headOf('/sports-123', markets)).toMatchObject({ status: 200, list: false });
    expect(headOf('/portfolio', markets)).toMatchObject({ status: 200, list: false });
    expect(headOf('/btc', [])).toMatchObject({ status: 200, list: false });
    expect(page('/sports-123')).toContain('noindex');
    expect(page('/sports-123')).not.toContain('canonical');
  });
  it('the list of pages is complete; a private copy asks search engines to stay away', () => {
    const m = sitemap(seo);
    for (const p of ['/', '/crypto', '/btc', '/politics-7']) expect(m).toContain(`<loc>https://nostrax.fun${p}</loc>`);
    expect(m).not.toContain('portfolio');
    expect(robots(seo)).toContain('Sitemap: https://nostrax.fun/sitemap.xml');
    const own = { site: '', markets: () => markets };
    expect(robots(own)).toBe('User-agent: *\nDisallow: /\n');
    expect(page('/', own)).toContain('noindex');
  });
});
