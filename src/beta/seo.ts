// What search engines and messengers see: they read the page as it arrives, before any program runs. Every address gets its own title and text, unknown addresses get "not found", and there is a list of all pages.
/** the part of a market that is needed here; /api/config gives more */
export interface SeoMarket {
  key: string;
  title: string;
  question: string;
  kind?: string;
  lengthS?: number;
}
export interface Seo {
  /** the public address, e.g. https://nostrax.fun; empty = a private or test copy: search engines are asked to stay away */
  site: string;
  markets(): readonly SeoMarket[];
}
export interface Head {
  title: string;
  text: string;
  status: 200 | 404;
  /** may be listed by search engines */
  list: boolean;
}
const SLOGAN = 'Prophecy, powered by the crowd.',
  TEST = 'Test version on Stellar Testnet: test dollars, no real money.';
const PAGES: Record<string, [title: string, text: string]> = {
  '/': [
    'Nostrax • Prediction markets on Stellar',
    `${SLOGAN} Crypto, sports and politics on Stellar. Testnet, test dollars.`,
  ],
  '/crypto': [
    'Crypto prediction markets',
    `Will Bitcoin or Ethereum go up or down? Rounds of 5 minutes, 1 hour and 1 day, decided on Stellar. ${TEST}`,
  ],
  '/sports': ['Sports prediction markets', `Trade on who wins the next NBA game. ${TEST}`],
  '/politics': ['Politics prediction markets', `Trade on elections and world events. ${TEST}`],
  '/leaderboard': ['Leaderboard', `The best forecasters on Nostrax by profit. ${TEST}`],
};
/** pages of one visitor, or second addresses: reachable, not listed */
const QUIET: Record<string, string> = { '/nba': 'Sports', '/watchlist': 'Watchlist', '/portfolio': 'Portfolio' };
const every = (s?: number) =>
  s === 300 ? 'every 5 minutes' : s === 3600 ? 'every hour' : s === 86_400 ? 'every day' : 'again and again';
const length = (s?: number) => (s === 300 ? ', 5 minutes' : s === 3600 ? ', 1 hour' : s === 86_400 ? ', 1 day' : '');
export function headOf(path: string, markets: readonly SeoMarket[]): Head {
  const p = path.replace(/(.)\/+$/, '$1'),
    page = PAGES[p];
  if (page) return { title: p === '/' ? page[0] : `${page[0]} · Nostrax`, text: page[1], status: 200, list: true };
  if (QUIET[p]) return { title: `${QUIET[p]} · Nostrax`, text: PAGES['/']![1], status: 200, list: false };
  const m = markets.find((x) => `/${x.key}` === p);
  if (m)
    return m.kind === 'rounds'
      ? {
          title: `${m.title}${length(m.lengthS)} · Nostrax`,
          text: `${m.question} A new round ${every(m.lengthS)}, decided by the contract on Stellar. ${TEST}`,
          status: 200,
          list: true,
        }
      : {
          title: `${m.title} · Nostrax`,
          text: `${m.title}${/[?.!]$/.test(m.title) ? '' : '.'} See the chance right now and trade on it. ${TEST}`,
          status: 200,
          list: true,
        };
  // a shared link to a market that is over, or no list of markets yet: the page opens, but is not listed
  if (/^\/(sports|politics)-[a-z0-9-]{1,60}$/.test(p) || !markets.length)
    return { title: PAGES['/']![0], text: PAGES['/']![1], status: 200, list: false };
  return { title: 'Page not found · Nostrax', text: PAGES['/']![1], status: 404, list: false };
}
const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
/** puts title, text and address into the page */
export function withHead(html: string, path: string, h: Head, seo: Seo): string {
  const title = esc(h.title),
    text = esc(h.text),
    url = esc(seo.site + path.replace(/(.)\/+$/, '$1')),
    listed = h.list && !!seo.site;
  const links = [
    ...Object.entries(PAGES).map(([p, [t]]) => [p, t] as const),
    ...seo.markets().map((m) => [`/${m.key}`, m.title] as const),
  ]
    .map(([p, t]) => `<li><a href="${esc(p)}">${esc(t)}</a></li>`)
    .join('');
  return html
    .replace(/<title>[^<]*<\/title>/, () => `<title>${title}</title>`)
    .replace(/(<meta name="description" content=")[^"]*/, (_m, a: string) => a + text)
    .replace(/(<meta property="og:title" content=")[^"]*/, (_m, a: string) => a + title)
    .replace(/(<meta property="og:description" content=")[^"]*/, (_m, a: string) => a + text)
    .replace(
      '</head>',
      () =>
        (listed
          ? `<link rel="canonical" href="${url}" /><meta property="og:url" content="${url}" />`
          : '<meta name="robots" content="noindex" />') + '</head>',
    )
    .replace(
      '<div id="root"></div>',
      () => `<div id="root"></div><noscript><h1>${title}</h1><p>${text}</p><ul>${links}</ul></noscript>`,
    );
}
export const robots = (seo: Seo): string =>
  seo.site
    ? `User-agent: *\nDisallow: /api/\nDisallow: /portfolio\nDisallow: /watchlist\nSitemap: ${seo.site}/sitemap.xml\n`
    : 'User-agent: *\nDisallow: /\n';
export const sitemap = (seo: Seo): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${[
    ...Object.keys(PAGES),
    ...seo.markets().map((m) => `/${m.key}`),
  ]
    .map((p) => `<url><loc>${esc(seo.site + p)}</loc></url>`)
    .join('\n')}\n</urlset>\n`;
