// REAL BROWSER TEST of the beta page (runs on Railway): a TEST user signs up, buys, sells, places and cancels a limit order through the page itself; phone and desktop sizes; the real Privy window must open. Screenshots are served for 20 minutes.
//   BASE=https://... TEST_LOGIN_PRIVATE=... node beta-page-test.mjs
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { extname } from 'node:path';
import { sign, randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
const BASE = process.env.BASE,
  PEM = process.env.TEST_LOGIN_PRIVATE.replace(/\\n/g, '\n'),
  run = randomBytes(3).toString('hex'),
  id = `page-${run}`,
  kp = Keypair.random(),
  shots = new Map();
let ok = 0,
  bad = 0;
const PATH = process.env.MARKET_PATH || '/btc-sol',
  UD = process.env.UPDOWN === '1',
  YES = UD ? 'Up' : 'BTC wins',
  other = UD ? 'down' : 'sol wins';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (name, v, info = '') => {
  v ? ok++ : bad++;
  console.log(`${v ? 'ok  ' : 'FAIL'} ${name} ${info}`.trim());
};
const e = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = () => {
  const n = Math.floor(Date.now() / 1000),
    m = `${e({ alg: 'ES256' })}.${e({ iss: 'nostrax-test', aud: 'nostrax-beta', sub: id, iat: n, exp: n + 3600 })}`;
  return `${m}.${sign('sha256', Buffer.from(m), { key: PEM, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
};
createServer((q, s) => {
  const x = shots.get(q.url.slice(1));
  if (x) {
    s.writeHead(200, { 'content-type': 'image/png' });
    s.end(x);
  } else {
    s.writeHead(200, { 'content-type': 'text/plain' });
    s.end([...shots.keys()].join('\n'));
  }
}).listen(process.env.PORT || 8080);
const b = await chromium.launch();
const errors = [];
async function page(size, test, already = false, path = PATH) {
  const c = await b.newContext({
    viewport: size,
    deviceScaleFactor: 1,
    isMobile: size.width < 500,
    hasTouch: size.width < 500,
  });
  if (process.env.PREVIEW === '1')
    await c.route(
      (u) => u.origin === new URL(BASE).origin && !u.pathname.startsWith('/api/'),
      (r) => {
        const n = new URL(r.request().url()).pathname,
          f = `dist${n}`;
        return r.fulfill({ path: extname(n) && existsSync(f) ? f : 'dist/index.html' });
      },
    );
  const p = await c.newPage();
  p.setDefaultTimeout(30_000);
  p.on('pageerror', (x) => errors.push(`page error: ${x.message}`.slice(0, 200)));
  p.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`.slice(0, 200));
  });
  if (test) {
    await p.exposeFunction('tTok', token);
    await p.exposeFunction('tSign', (h) =>
      Buffer.from(kp.sign(Buffer.from(h.replace(/^0x/, ''), 'hex'))).toString('hex'),
    );
    await p.addInitScript(
      ([user, address, already]) => {
        window.__nostraxTestLogin = (set) => {
          const mk = (userId) => ({
            ready: true,
            userId,
            login: async () => {
              sessionStorage.setItem('t', '1');
              set(mk(user));
            },
            logout: async () => {
              sessionStorage.removeItem('t');
              set(mk(null));
            },
            token: () => (userId ? window.tTok() : Promise.resolve(null)),
            wallet: async () => ({ address, signHash: (h) => window.tSign(h) }),
          });
          set(mk(already || sessionStorage.getItem('t') ? user : null)); /* like Privy: a reload keeps the login */
        };
      },
      [`test:${id}`, kp.publicKey(), already],
    );
  }
  await p.goto(BASE + path);
  return p;
}
const shot = async (p, n) => shots.set(`${n}.png`, await p.screenshot());
const text = (p) => p.locator('body').innerText();
const until = async (p, f, ms) => {
  const t = Date.now();
  while (Date.now() - t < ms) {
    const x = await text(p);
    if (f(x)) return x;
    await sleep(250);
  }
  return null;
};
const menu = async (p, name, item) => {
  await p.locator(`[title="${name}"]`).first().click();
  const x = p.locator('[role=menuitem]');
  await (item ? x.filter({ hasText: item }) : x).first().click();
};
const left = () => 300 - ((Date.now() / 1000) % 300);
const room = async (s) => {
  while (left() < s) await sleep(1000);
};
const TRADE = process.env.TRADE === '1'; /* only: sign up, then buy and sell in the trending markets */
const step = async (n, f) => {
  if (TRADE && !['sign up', 'trending trade'].includes(n)) return;
  try {
    await f();
  } catch (x) {
    check(
      n,
      false,
      String(x.message ?? x)
        .replace(/\s+/g, ' ')
        .slice(0, 700),
    );
  }
};
if (process.env.CHECK_ROUNDS?.trim()) {
  /* the public check page: list, honest rounds with the receipts of an earlier run, and a forged receipt; then the end */ const mine =
      JSON.parse(process.env.RECEIPTS || '[]'),
    done = (q) => q.locator('body[data-done], .wrong').first().waitFor({ timeout: 120_000 });
  await step('check page', async () => {
    const list = await page({ width: 1280, height: 900 }, false, false, '/check.html');
    await until(list, (x) => /traded/.test(x), 20_000);
    check(
      'check: finished rounds with trades are listed',
      (await list.locator('.row .btn').count()) > 0,
      `${await list.locator('.row .btn').count()}`,
    );
    await shot(list, 'c-list');
    await list.close();
    for (const [i, r] of process.env.CHECK_ROUNDS.split(',').entries()) {
      const own = mine.filter((q) => q.roundId === r);
      for (const [kind, set] of [
        ['honest', own],
        ...(own.length ? [['forged receipt', [{ ...own[0], entry: own[0].entry + 1 }]]] : []),
      ]) {
        const c = await b.newContext({ viewport: i ? { width: 390, height: 844 } : { width: 1280, height: 900 } }),
          q = await c.newPage();
        await q.addInitScript((v) => localStorage.setItem('nostrax-receipts', v), JSON.stringify(set));
        const at = Date.now();
        await q.goto(`${BASE}/check.html?round=${r}`);
        await done(q);
        const x = await text(q),
          good = kind === 'honest';
        check(
          `check: ${kind} round ${i + 1}`,
          good
            ? /Everything fits/.test(x) && (!own.length || x.includes(`${own.length} of ${own.length} receipts`))
            : /does not fit/.test(x) && /not signed by this server/.test(x),
          `${Date.now() - at} ms: ${x.replace(/\s+/g, ' ').slice(150, 700)}`,
        );
        check('check: fits the width', await q.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        shots.set(`c-${i}-${good ? 'honest' : 'forged'}.png`, await q.screenshot({ fullPage: true }));
        await c.close();
      }
    }
  });
  if (errors.length) console.log('browser messages:', [...new Set(errors)].slice(0, 5).join(' | '));
  console.log(`PAGE TEST END: ${ok} ok, ${bad} failed`);
  await b.close();
  setTimeout(() => process.exit(0), 20 * 60_000);
  await new Promise(() => undefined);
}
if (process.env.GAME !== '1')
  /* GAME=1: only the pages of games, for the test copy with a simulated game */ await step('home page', async () => {
    const p = await page({ width: 1280, height: 900 }, false, false, '/');
    while (left() < 90) await sleep(1000);
    /* no offers in the last minute of a round */ const offered = (
        await (await fetch(`${BASE}/api/config`)).json()
      ).markets
        .filter((m) => m.kind !== 'event' || (m.open && !m.playing))
        .sort((a, b) => (a.hot ?? -1) - (b.hot ?? -1))
        .filter(
          (m, i, l) => l.findIndex((x) => (x.set?.key ?? x.key) === (m.set?.key ?? m.key)) === i,
        ) /* one card for each question or game */,
      n = offered.length,
      // a market without any offer (the bot has no clear price to follow) shows none; a question counts when all its parts are empty
      empty = new Set(
        (await (await fetch(`${BASE}/api/cards?markets=${offered.map((m) => m.key).join()}`)).json()).cards
          .filter((c) => !c.rounds[0]?.book?.asks.length && !c.rounds[0]?.book?.bids.length)
          .map((c) => c.market),
      ),
      quiet = offered.filter((m) =>
        m.kind !== 'event' ? process.env.NO_ROUND_BOT === '1' : !m.playing && empty.has(m.key),
      ).length;
    /* a test copy without a market maker for the 5-minute rounds */ let g = false;
    /* games being played have a score instead of prices */ const tiles = () => p.locator('.market-tile:not(.playing)');
    for (let i = 0; i < 80 && !g; i++) {
      await sleep(500);
      g =
        (await tiles().evaluateAll((l) => l.map((x) => x.textContent))).filter((x) => /\d¢/.test(x)).length >=
        n - quiet; /* an almost decided round has offers for one side only */
    }
    check(
      'home: a card with prices for every market',
      g && (await tiles().count()) === n && quiet <= 3,
      `${n} markets, ${quiet} without any offer right now`,
    );
    const cards = await tiles().allInnerTexts();
    check('home: a card for every market is there', cards.length === n);
    {
      /* the carousel */ const slides = p.locator('.stageCard'),
        k = await slides.count(),
        at = () => p.locator('.stageTrack').evaluate((e) => Math.round((e.scrollLeft / e.clientWidth) * 100) / 100),
        dot = () =>
          p.locator('.dots button').evaluateAll((l) => l.findIndex((x) => x.getAttribute('aria-current') === 'true'));
      await p.mouse.move(5, 5);
      check(
        'carousel: several markets, one in view',
        k >= 3 && (await p.locator('.stageCard:not([inert])').count()) === 1,
        `${k} slides`,
      );
      const a0 = await at();
      let moved = false;
      for (let i = 0; i < 24 && !moved; i++) {
        await sleep(500);
        moved = (await at()) !== a0;
      }
      check('carousel: moves on by itself', moved);
      await sleep(1500);
      await p.locator('.stage').hover();
      const a1 = await at();
      await sleep(9500);
      check('carousel: waits while the mouse is on it', (await at()) === a1);
      for (let i = 0; i < k; i++) {
        await p.locator('.dots button').nth(i).click();
        await sleep(1300);
        const good = (await at()) === i && (await dot()) === i,
          z = await slides.nth(i).evaluate((e) => ({
            over: e.scrollHeight - e.clientHeight,
            wide: e.scrollWidth - e.clientWidth,
            line: e.querySelectorAll('polyline').length,
            title: e.querySelector('h2').textContent,
            foot: e.querySelector('.stageFoot').textContent,
          }));
        check(
          `carousel: dot ${i + 1} shows its market with a chart`,
          good && z.line >= 1 && z.over <= 1 && z.wide <= 1,
          JSON.stringify(z),
        );
        await shot(p, `c-${i}`);
      }
      await p.locator('.stageNav > button').last().click();
      await sleep(1500);
      check('carousel: after the last one comes the first', (await at()) === 0);
      await p.locator('.stageNav > button').first().click();
      await sleep(1500);
      check('carousel: before the first one comes the last', (await at()) === k - 1);
      await p.mouse.move(5, 5);
      await sleep(9500);
      check('carousel: stays where the user left it', (await at()) === k - 1);
      await p.locator('.dots button').first().click();
      await sleep(1200);
      {
        const i = p.getByLabel('Search markets');
        await i.click();
        const o = await i.evaluate((e) => {
          const c = getComputedStyle(e);
          return `${c.outlineStyle} ${getComputedStyle(e.parentElement).boxShadow}`;
        });
        check(
          'a text field has no yellow border while typing',
          /^none/.test(o) && !/253, 218, 36|166, 134, 0/.test(o),
          o,
        );
        await shot(p, 'f-search');
        await p.keyboard.press('Escape');
        const seen = new Set();
        for (let j = 0; j < 45; j++) {
          await p.keyboard.press('Tab');
          seen.add(
            await p.evaluate(() => {
              const c = getComputedStyle(document.activeElement);
              return c.outlineStyle === 'none' ? 'none' : c.outlineColor;
            }),
          );
        }
        check(
          'no yellow ring on anything reached with the keyboard',
          ![...seen].some((x) => /253, 218, 36|166, 134, 0/.test(x)) && seen.has('rgb(138, 138, 138)'),
          [...seen].join(' '),
        );
        await p.evaluate(() => scrollTo(0, 0));
      }
      check(
        'home: hot topics and games beside it',
        (await p.locator('.hotRow').count()) >= 3 || (await p.locator('.hotGame').count()) >= 1,
      );
    }
    await shot(p, '0-home');
    const a = await p.locator('.tile-time').first().innerText();
    await sleep(2100);
    check('home: the clock runs', a !== (await p.locator('.tile-time').first().innerText()));
    const second = p.locator('.market-tile:not(.playing)').nth(1),
      name = await second.locator('h3 a').first().innerText();
    await second.locator('.outcome').nth(1).click();
    await until(p, (x) => /Order book/.test(x), 15_000);
    check(
      'home: a side opens its market with that side chosen',
      (await text(p)).includes(name) /* a match has its own title, the question is in the list below it */ &&
        new URL(p.url()).pathname !== '/' &&
        (await p.locator('.outcomes .outcome').nth(1).getAttribute('class')).includes('active'),
    );
    await p.goBack();
    check('home: back returns to the cards', !!(await until(p, (x) => /All markets/.test(x), 5000)));
    await p
      .locator('.market-tile')
      .first()
      .click({ position: { x: 35, y: 78 } });
    await until(p, (x) => /Order book/.test(x), 15_000);
    check('home: the card itself opens its market', new URL(p.url()).pathname === '/' + offered[0].key);
    await p.locator('.brand').click();
    await until(p, (x) => /All markets/.test(x), 5000);
    check('home: the logo leads home', new URL(p.url()).pathname === '/');
    await menu(p, 'More pages', 'Leaderboard');
    await p.locator('.back').click();
    check('home: back from the leaderboard leads home', new URL(p.url()).pathname === '/');
    for (const [name, path, want] of [
      ['Cryptocurrency', '/crypto', /BTC Up or Down/],
      ['Sports', '/sports', /The most popular games right now[\s\S]*(Starts |appears here by itself)/],
      ['Politics', '/politics', /Politics/],
    ]) {
      await p.locator('nav button', { hasText: name }).click();
      check(`page ${name}`, !!(await until(p, (x) => want.test(x), 8000)) && new URL(p.url()).pathname === path);
      await sleep(1200);
      await shot(p, `0-page${path.replace('/', '-')}`);
    }
    await p.locator('.brand').click();
    await p
      .getByLabel('Search markets')
      .fill(offered.some((m) => m.key.startsWith('eth')) ? 'ethereum' : offered.at(-1).title.slice(0, 20));
    check(
      'search finds a market',
      !!(await until(p, () => true, 200)) &&
        ((x) =>
          offered.some((m) => m.key.startsWith('eth'))
            ? x.includes('ETH')
            : x.includes(offered.at(-1).title.slice(0, 20)) || x.includes(offered.at(-1).set.title))(
          (await p.locator('.results button').allInnerTexts()).join(),
        ),
    );
    await p.locator('.results button').first().click();
    check(
      'and opens it',
      !!(await until(p, (x) => /Order book/.test(x), 8000)) &&
        new URL(p.url()).pathname === '/' + (offered.some((m) => m.key === 'eth') ? 'eth' : offered.at(-1).key),
    );
    await p.getByLabel('Add to watchlist').first().click();
    await menu(p, 'More pages', 'Watchlist');
    check(
      'watchlist keeps a bookmark',
      !!(await until(p, (x) => /Watchlist/.test(x), 3000)) && (await p.locator('.market-tile').count()) === 1,
    );
    await p.locator('.brand').click();
    await p.getByRole('button', { name: 'How it works' }).first().click();
    check(
      'home: explanation names both ways of deciding',
      /Reflector[\s\S]*recorded on Stellar by our server[\s\S]*not decided by an oracle/.test(
        await p.locator('dialog').innerText(),
      ),
    );
    await p.getByLabel('Close', { exact: true }).click();
    if (process.env.PREVIEW !== '1') {
      await p.getByRole('button', { name: 'Log in' }).click();
      let w = false;
      for (let i = 0; i < 40 && !w; i++) {
        await sleep(500);
        w = (await p.locator('#privy-dialog, #privy-modal-content').count()) > 0;
      }
      check('home: login opens there and stays there', w && new URL(p.url()).pathname === '/');
    }
    await p.context().close();
    for (const [w, k] of [
      [390, 'phone'],
      [820, 'tablet'],
    ]) {
      const m = await page({ width: w, height: 844 }, false, false, '/');
      await until(m, (x) => (x.match(/\d%/g) ?? []).length >= 4, 20_000);
      const s = await m.evaluate(() => document.documentElement.scrollWidth);
      check(`home: fits on a ${k}`, s <= w, `width ${s}`);
      shots.set(`0-home-${k}.png`, await m.screenshot({ fullPage: true }));
      const over = await m
        .locator('.stageCard')
        .evaluateAll(
          (l) => l.filter((e) => e.scrollWidth - e.clientWidth > 1 || e.scrollHeight - e.clientHeight > 1).length,
        );
      check(`carousel: nothing sticks out on a ${k}`, over === 0, `${over} cards`);
      await m.context().close();
    }
  });
if (process.env.PREVIEW === '1')
  await step('Yes and No buttons', async () => {
    const p = await page(
      { width: 1280, height: 900 },
      false,
      false,
      '/politics',
    ); /* dates of a politics question: plain Yes and No, the price only under the mouse */
    await until(p, (x) => /\d%/.test(x), 20_000);
    await sleep(1500);
    const box = p
        .locator('.several .choice.yn')
        .filter({ hasText: /\d¢[\s\S]*\d¢/ })
        .first(),
      yes = box.locator('.yes'),
      no = box.locator('.no');
    if (!(await box.count())) {
      check('Yes and No buttons: NOT TESTED, no question with several dates', false);
      return;
    }
    const seen = (l) => l.innerText().then((x) => x.trim());
    {
      const rows = await p
        .locator('.market-tile.several')
        .evaluateAll((l) => l.map((c) => [...c.querySelectorAll('.partRow > b')].map((b) => parseInt(b.textContent))));
      check(
        'cards: a question shows its two most likely answers',
        rows.length > 0 && rows.every((r) => r.length === 2 && !(r[1] > r[0])),
        JSON.stringify(rows).slice(0, 120),
      );
      const h = await p
        .locator('.market-tile')
        .evaluateAll((l) => l.map((c) => Math.round(c.getBoundingClientRect().height)));
      check('cards: small', Math.max(...h) <= 185, `${Math.min(...h)} to ${Math.max(...h)} high`);
      const cut = await p
        .locator('.market-tile')
        .evaluateAll((l) => l.filter((c) => c.scrollWidth > c.clientWidth + 1).length);
      check('cards: nothing sticks out', cut === 0);
    }
    check(
      'dates: the buttons say only Yes and No',
      (await seen(yes)) === 'Yes' && (await seen(no)) === 'No',
      `${await seen(yes)} / ${await seen(no)}`,
    );
    await shot(p, 'yn-plain');
    const w = (await yes.boundingBox()).width;
    await yes.hover();
    await sleep(300);
    check(
      'dates: the mouse shows the price, the button keeps its size',
      /^[\d.]+¢$/.test(await seen(yes)) &&
        (await seen(no)) === 'No' &&
        Math.abs((await yes.boundingBox()).width - w) < 0.5,
      await seen(yes),
    );
    await shot(p, 'yn-yes');
    await no.hover();
    await sleep(300);
    check('dates: the same for No', /^[\d.]+¢$/.test(await seen(no)) && (await seen(yes)) === 'Yes', await seen(no));
    await no.click();
    await until(p, (x) => /Order book/.test(x), 15_000);
    await sleep(1500);
    await p.mouse.move(5, 5);
    await shot(p, 'yn-market');
    check(
      'dates: a click on No chooses No',
      (await p.locator('.partsList .isChosen .no').getAttribute('class')).includes('chosen'),
    ); /* the page of the question: one chart for all answers, one row for each */
    const inRow = p.locator('.answers .partRow'),
      nr = await inRow.count();
    await until(p, (x) => /Buy\s+Yes[\s\S]*¢/.test(x), 8000);
    check(
      'question: every answer has its row with both prices',
      nr > 1 && (await inRow.allInnerTexts()).every((x) => /\d%/.test(x) && /Buy\s+Yes[\s\S]*Buy\s+No/.test(x)),
      `${nr} answers`,
    );
    await p
      .locator('.questionChart polyline')
      .first()
      .waitFor({ state: 'attached', timeout: 15_000 })
      .catch(() => undefined);
    const nl = await p.locator('.questionChart polyline').count();
    check(
      'question: the chart has a line for each answer, four at most',
      nl > 1 && nl === Math.min(4, nr) && (await p.locator('.legend span').count()) === nl,
      `${nl} lines`,
    );
    const g = await p.locator('.questionChart .graph').boundingBox();
    await p.mouse.move(g.x + g.width * 0.93, g.y + 90);
    await sleep(300);
    check('question: the mouse shows all chances at that time', (await p.locator('.cross em').count()) === nl);
    await shot(p, 'q-hover');
    await p.locator('.spans button', { hasText: '1H' }).click();
    await sleep(300);
    check(
      'question: one hour can be chosen',
      (await p.locator('.questionChart polyline').count()) > 0 &&
        (await p.locator('.spans [aria-pressed=true]').innerText()) === '1H',
    );
    await p.evaluate(() => scrollTo(0, 200));
    const from = await p.evaluate(() => scrollY),
      last = inRow.nth(nr - 1),
      part = (await last.locator('a').innerText()).trim(),
      url = p.url();
    await last.locator('.yes').click();
    await sleep(1500);
    check(
      'question: another answer is chosen without leaving the page',
      (nr < 2 || p.url() !== url) &&
        (await last.locator('.yes').getAttribute('class')).includes('chosen') &&
        (await p.locator('.cryptoTradeTitle').innerText()).includes(part) &&
        Math.abs((await p.evaluate(() => scrollY)) - from) < 5,
      part,
    );
    await shot(p, 'q-other');
    {
      const m = await page({ width: 390, height: 844 }, false, false, new URL(p.url()).pathname);
      await m
        .locator('.questionChart polyline')
        .first()
        .waitFor({ state: 'attached', timeout: 20_000 })
        .catch(() => undefined);
      await sleep(500);
      check('question: fits on a phone', (await m.evaluate(() => document.documentElement.scrollWidth)) <= 390);
      shots.set('q-phone.png', await m.screenshot({ fullPage: true }));
      await m.locator('.answers .odd.no').first().click();
      await sleep(700);
      const z = await m
        .locator('.sheet.show')
        .boundingBox()
        .catch(() => null);
      check(
        'question on a phone: a tap on No opens the sheet with No',
        !!z &&
          Math.abs(z.y + z.height - 844) < 2 &&
          (await m.locator('.sheet .outcome.active').innerText()).startsWith('No'),
      );
      await shot(m, 'q-sheet');
      await m.mouse.click(195, 40);
      await sleep(300);
      check('question on a phone: a tap beside it closes the sheet', (await m.locator('.sheet.show').count()) === 0);
      await m.context().close();
    }
  });
if (process.env.PREVIEW === '1') {
  const ev = (await (await fetch(`${BASE}/api/config`)).json()).markets.filter(
    (m) => m.kind === 'event' && (m.open || m.playing),
  );
  const kinds = {},
    sample = ev.filter((m) => {
      const k = `${m.playing}${m.group}${m.names[0] === 'Yes'}${m.line !== undefined}`;
      kinds[k] = (kinds[k] ?? 0) + 1;
      return kinds[k] <= 2;
    });
  /* two of every kind */ console.log(`${ev.length} sports and politics markets, ${sample.length} looked at`);
  await Promise.all(
    [
      [1280, 900, 'desk'],
      [390, 844, 'phone'],
    ].map(async ([w, h, k]) => {
      for (const [n, u] of [
        ...(process.env.GAME === '1'
          ? [['home', '/']]
          : [
              ['btc', '/btc'],
              ['btc-sol', '/btc-sol'],
              ['leaderboard', '/leaderboard'],
              ['portfolio', '/portfolio'],
            ]),
        ['sportspage', '/sports'],
        ...sample.map((m) => [
          m.playing && m.open
            ? `ingame-${m.names.join('-')}`
            : m.playing
              ? `playing-${m.names.join('-')}`
              : `${m.group}-${m.key.slice(-6)}`,
          '/' + m.key,
        ]),
      ]) {
        const q = await page({ width: w, height: h }, false, false, u);
        await until(q, (x) => /\d¢|Rank|Portfolio/.test(x), 8000);
        await sleep(2500);
        const sw = await q.evaluate(() => document.documentElement.scrollWidth);
        check(`${k} ${n} fits`, sw <= w, `width ${sw}`);
        if (n === 'home') {
          const t = await text(q);
          check(
            `${k} home: a game being played shows its score and can be traded`,
            /Live · /.test(t) &&
              (k === 'phone' /* there behind a tab */ || /Trading is open/.test(t)) &&
              (await q.locator('.market-tile.playing .outcome').count()) >= 2,
            t.slice(0, 200),
          );
        } else if (/^ingame/.test(n)) {
          const o = q.locator('.openBet');
          if (k === 'phone' && (await o.count())) await o.click();
          await sleep(300);
          const t = await text(q);
          check(
            `${k} ${n}: live score, trading stays open`,
            /Live · /.test(t) && /Trading stays open during the game/.test(t),
            t.slice(0, 200),
          );
          check(
            `${k} ${n}: the buy panel is there and tells of the wait`,
            (await q.locator('.trade-card').isVisible()) && /waits 3 seconds/.test(t),
          );
          check(`${k} ${n}: the data source is not named`, !/predict\.?fun|polymarket/i.test(t));
        } else if (/^playing/.test(n)) {
          const t = await text(q);
          check(
            `${k} ${n}: shows where the game stands`,
            /* a match asked as a question has the other layout, without a score */
            (/Trading ended when the match started/.test(t) ||
              (/Live|Final|Started|Starting/.test(t) && /Trading ended when the game started/.test(t))) &&
              !/account to trade/.test(t),
            t.slice(0, 200),
          );
          check(`${k} ${n}: the data source is not named`, !/predict\.?fun|polymarket/i.test(t));
        } else if (n === 'sportspage' && !ev.some((m) => m.group === 'sports' && m.open && !m.playing))
          check(
            `${k} sports: says that the next game appears by itself`,
            /next (one|game) appears here by itself/.test(await text(q)),
          );
        else if (!/board|portfolio/.test(n)) {
          if (/^btc/.test(n) && k === 'phone') {
            await room(75);
            await sleep(2500);
          }
          /* no trading in the last minute of a round */ const o = q
            .locator('.openBet, .barBuy, .answers .odd:enabled')
            .first();
          if (k === 'phone') {
            await o.waitFor({ timeout: 15000 }).catch(() => undefined);
            if (await o.count()) await o.click();
          }
          await sleep(600);
          check(`${k} ${n}: the buy panel is visible`, await q.locator('.trade-tabs').isVisible());
          if (k === 'phone' && (await q.locator('.sheet.show').count())) {
            await shot(q, `s-${n}`);
            const z = await q.locator('.sheet.show').boundingBox();
            check(
              `${k} ${n}: the sheet stands on the lower edge`,
              Math.abs(z.y + z.height - h) < 2 && z.y > 40,
              `${Math.round(z.y)} to ${Math.round(z.y + z.height)}`,
            );
          }
          if (/sports|politics/.test(n))
            check(`${k} ${n}: the data source is not named`, !/predict\.?fun|polymarket/i.test(await text(q)));
        }
        shots.set(`p-${k}-${n}.png`, await q.screenshot({ fullPage: true }));
        await q.context().close();
      }
    }),
  );
  const own = errors.filter((x) => !/privy|walletconnect|favicon|Failed to load resource/i.test(x));
  {
    // a wrong address and a market that is over lead to the home page, with a word why
    for (const [at, why] of [
      ['/there-is-nothing', /does not exist/],
      ['/sports-1', /market is over/],
    ]) {
      const q = await page({ width: 1280, height: 900 }, false, false, at);
      const ok = await q
        .waitForFunction((x) => location.pathname === '/' && new RegExp(x).test(document.body.innerText), why.source, {
          timeout: 20_000,
        })
        .then(
          () => true,
          () => false,
        );
      check(`address ${at}: the home page with the reason`, ok, q.url());
      await q.context().close();
    }
  }
  check('no errors inside the page', own.length === 0, own.slice(0, 3).join(' | '));
  console.log(`PAGE TEST END: ${ok} ok, ${bad} failed (PREVIEW, home page only)`);
  await b.close();
  setTimeout(() => process.exit(0), 20 * 60_000);
  await new Promise(() => {});
}
await step('guest view', async () => {
  const p = await page({ width: 1280, height: 900 }, false);
  const t = await until(
    p,
    (x) => /BTC (leading|·)|SOL leading|Tied|Currently (up|down)/.test(x) && /Order book/.test(x) && /\d¢/.test(x),
    90_000,
  ); /* no offers in the last minute of a round */
  await p.locator('.cryptoDisclosure summary').click();
  check(
    'the order book opens',
    !!(
      (await until(
        p,
        (x) => /Bids\s+Shares[\s\S]*Asks\s+Shares/.test(x) && /Bids[\s\S]*\d¢[\s\S]*Rules/.test(x),
        100_000,
      )) /* an almost decided round has offers for one side only, its last minute none */
    ),
  );
  check('prices, leader and order book are shown', !!t);
  const y = await text(p);
  check(
    'texts of the test version and rule',
    y.includes('Simulated dollars, no real money') &&
      /An exact tie pays 50\/50|Exactly the same price pays 50\/50/.test(y),
  );
  if (process.env.UPDOWN === '1') {
    /* the oracle publishes the start price about half a minute after the start */ await until(
      p,
      (x) => /Price to beat\s+\$/.test(x),
      60_000,
    );
    const v = await p.locator('.coin-stats').innerText(),
      n = [...(await p.locator('.coin-stats strong').allInnerTexts()).join(' ').matchAll(/\$([\d,.]+)/g)].map((x) =>
        Number(x[1].replace(/,/g, '')),
      ),
      up = /Currently up/.test(v);
    check(
      'the shown price agrees with up or down',
      n.length === 2 && (/Currently (up|down)/.test(v) ? (up ? n[0] >= n[1] : n[0] <= n[1]) : true),
      v.replace(/\s+/g, ' '),
    );
  }
  check('the running round is marked as an estimate', /Live estimate, Reflector decides/.test(y));
  check('no leftovers of the design preview', !/Preview|Example|Demo/i.test(y));
  let line = 0;
  for (let i = 0; i < 24 && line <= 2; i++) {
    line = (
      (await p
        .locator('svg.chart polyline')
        .first()
        .getAttribute('points', { timeout: 500 })
        .catch(() => '')) ?? ''
    ).split(' ').length;
    if (line <= 2) await sleep(500);
  }
  /* a round that has just begun has no line yet */ check('chart is drawn', line > 2);
  await shot(p, '1-guest-desktop');
  await menu(p, 'Past rounds');
  const z = await until(p, (x) => /Round finished/.test(x), 5000);
  check('a finished round shows winner and proof', !!z && /wins|is right|Tie/.test(z) && /View oracle prices/.test(z));
  await sleep(1000);
  check('no false message while the chart loads', !/No chart/.test(await text(p)));
  check(
    'the finished chart says that the prices are final',
    !!(await until(p, (x) => /Final prices from Reflector/.test(x), 12_000)),
  );
  await shot(p, '2-finished-round');
  await p.getByRole('button', { name: 'Odds', exact: true }).click();
  await sleep(300);
  await shot(p, '2b-finished-odds');
  await p.getByRole('button', { name: 'Price', exact: true }).click();
  await p.getByRole('button', { name: 'Current round' }).click();
  await p.getByRole('button', { name: 'Log in' }).click();
  let modal = false;
  for (let i = 0; i < 40 && !modal; i++) {
    await sleep(500);
    modal = /email|google/i.test(
      (
        await p
          .locator('#privy-dialog, #privy-modal-content, [id^="headlessui-dialog"]')
          .allInnerTexts()
          .catch(() => [])
      ).join(' '),
    );
  }
  check('the real Privy login window opens', modal);
  await shot(p, '3-privy-window');
  console.log(
    '     Privy shows:',
    JSON.stringify(
      (
        await p
          .locator('#privy-dialog, #privy-modal-content')
          .allInnerTexts()
          .catch(() => [])
      )
        .join(' ')
        .slice(0, 200),
    ),
    '| page:',
    (await p.locator('.trade-feedback').allInnerTexts()).join(' ').slice(0, 120),
  );
  await p.context().close();
});
let p;
await step('sign up', async () => {
  p = await page({ width: 1280, height: 900 }, true);
  await until(p, (x) => /Order book/.test(x), 20_000);
  await p.getByRole('button', { name: 'Create account to trade' }).click();
  await sleep(2500);
  const given = await p.locator('#username').inputValue();
  check('a username is already filled in', /^[A-Za-z]{6,20}$/.test(given), given);
  await p.getByRole('button', { name: 'Another name' }).click();
  await sleep(2500);
  check('another one can be asked for', (await p.locator('#username').inputValue()) !== given);
  await shot(p, '3b-username');
  await p.locator('#username').fill('ab');
  await p.getByRole('button', { name: 'Continue', exact: true }).click();
  check('a too short name is refused', !!(await until(p, (x) => (x.match(/3 to 20 letters/g) ?? []).length > 1, 4000)));
  await p.locator('#username').fill('admin');
  await p.getByRole('button', { name: 'Continue', exact: true }).click();
  check('a reserved name is refused', !!(await until(p, (x) => /reserved/.test(x), 6000)));
  await p.locator('#username').fill(`page_${run}`);
  const t = Date.now();
  await p.getByRole('button', { name: 'Continue', exact: true }).click();
  await sleep(6000);
  await shot(p, '4-account-setup');
  await p.getByRole('button', { name: 'Go to market' }).click({ timeout: 150_000 });
  check('account opened through the page', true, `${Math.round((Date.now() - t) / 1000)} s`);
  check('1,000 test dollars', /\$1,000\.00/.test(await text(p)));
});
if (TRADE) {
  await step('trending trade', async () => {
    if (process.env.MONEY === 'out') {
      /* logging out from the menu, at different moments after opening the page */ for (const [i, wait] of [
        0, 60, 150, 300, 700, 3000,
      ].entries()) {
        const phone = i % 2 === 1,
          m = await page(phone ? { width: 390, height: 844 } : { width: 1280, height: 900 }, true, true, '/portfolio');
        await m.locator('.profile-buttons').waitFor();
        await sleep(wait);
        const before = errors.length;
        await m.getByTitle('Menu', { exact: true }).click();
        await m.getByRole('menuitem', { name: 'Log out' }).click();
        await until(m, (x) => /Log in/.test(x), 8_000);
        await sleep(2500);
        /* late answers */ const x = await text(m),
          head = await m
            .locator('.account-btn')
            .innerText()
            .catch(() => 'no header');
        check(
          `log out ${i + 1} (${phone ? 'phone' : 'computer'}, ${wait} ms)`,
          head === 'Log in' && !/Trading balance/.test(x),
          `${head} | ${x.replace(/\s+/g, ' ').slice(0, 260)} | ${errors.slice(before).join(' ; ')}`,
        );
        await shot(m, `o-${i + 1}`);
        await m.close();
      }
      return;
    }
    if (process.env.MONEY === '1') {
      /* moving money both ways with a real wallet signature on Testnet */ const m = await page(
          { width: 1280, height: 900 },
          true,
          true,
          '/portfolio',
        ),
        row = async (n) =>
          Number(
            (await m.locator('.profile-card dl').innerText())
              .split(n)[1]
              ?.match(/\$([\d,.]+)/)?.[1]
              .replace(/,/g, ''),
          ),
        both = async () => [await row('Trading balance'), await row('In your wallet')],
        is = async (t, w) => {
          for (let i = 0; i < 40; i++) {
            const x = await both();
            if (x[0] === t && x[1] === w) return true;
            await sleep(500);
          }
          return false;
        },
        open = async (n) => {
          await m.locator('.profile-buttons button', { hasText: n }).click();
          await m.locator('#moveAmount').waitFor();
        },
        send = () => m.locator('dialog .primary').click(),
        said = (re, ms = 90_000) => until(m, (x) => re.test(x), ms);
      check('money: start with everything in the trading balance', await is(1000, 0), String(await both()));
      await open('Withdraw');
      check(
        'money: too much is refused at once',
        (await m.locator('#moveAmount').fill('1000.01'),
        await sleep(200),
        /not free right now/.test(await m.locator('dialog').innerText()) &&
          !(await m.locator('dialog .primary').isEnabled())),
      );
      await m.locator('#moveAmount').fill('250.5');
      check(
        'money: no yellow border around the amount',
        (await m.locator('#moveAmount').evaluate((e) => getComputedStyle(e).outlineStyle)) === 'none',
      );
      await shot(m, 'm-withdraw');
      let t = Date.now();
      await send();
      check('money: the wait is shown', !!(await said(/seconds left/, 30_000)));
      await shot(m, 'm-wait');
      check(
        'money: withdrawal arrives in the wallet',
        !!(await said(/\$250\.50 is in your wallet/)) && (await is(749.5, 250.5)),
        `${Math.round((Date.now() - t) / 1000)} s, ${await both()}`,
      );
      await shot(m, 'm-done');
      await m.locator('dialog .primary').click();
      await open('Deposit');
      await m.getByRole('button', { name: 'Max' }).click();
      check('money: Max is the wallet', (await m.locator('#moveAmount').inputValue()) === '250.5');
      await shot(m, 'm-add');
      t = Date.now();
      await send();
      check(
        'money: added again',
        !!(await said(/\$250\.50 added to your trading balance/)) && (await is(1000, 0)),
        `${Math.round((Date.now() - t) / 1000)} s, ${await both()}`,
      );
      await m.locator('dialog .primary').click();
      await open('Withdraw');
      await m.locator('#moveAmount').fill('100');
      await send();
      await said(/seconds left/, 30_000);
      await m.reload();
      check(
        'money: a closed page finds the withdrawal again',
        !!(await said(/A withdrawal of \$100\.00 is waiting/, 20_000)) && (await is(900, 0)),
        String(await both()),
      );
      await shot(m, 'm-waiting');
      await m.getByRole('button', { name: 'Cancel it' }).click();
      check(
        'money: cancel gives it back',
        !!(await said(/Withdrawal canceled/)) && (await is(1000, 0)),
        String(await both()),
      );
      await open('Withdraw');
      await m.locator('#moveAmount').fill('40');
      await send();
      await said(/seconds left/, 30_000);
      await m.reload();
      await said(/is waiting/, 20_000);
      await m.getByRole('button', { name: 'Finish' }).click();
      check(
        'money: a closed page can finish it',
        !!(await said(/\$40\.00 is in your wallet/)) && (await is(960, 40)),
        String(await both()),
      );
      const q = await page({ width: 390, height: 844 }, true, true, '/portfolio');
      await until(q, (x) => /In your wallet/.test(x) && /\$40\.00/.test(x), 20_000);
      check('money: portfolio fits on a phone', (await q.evaluate(() => document.documentElement.scrollWidth)) <= 390);
      await shot(q, 'm-phone');
      await q.locator('.profile-buttons button', { hasText: 'Deposit' }).click();
      await sleep(500);
      await shot(q, 'm-phone-add');
      const names = (await m.locator('.profile-buttons button').allInnerTexts()).join();
      check('portfolio has only Deposit and Withdraw', names === 'Deposit,Withdraw', names);
      await q.keyboard.press('Escape');
      await q.reload();
      await until(q, (x) => /In your wallet/.test(x), 20_000);
      await q.getByTitle('Menu', { exact: true }).click();
      await sleep(300);
      check('phone: Log out is in the menu', await q.getByRole('menuitem', { name: 'Log out' }).isVisible());
      await shot(q, 'm-phone-menu');
      await m.getByTitle('Menu', { exact: true }).click();
      await sleep(300);
      await shot(m, 'm-menu');
      await m.getByRole('menuitem', { name: 'Log out' }).click();
      check(
        'computer: Log out in the menu works',
        !!(await until(m, (x) => /Log in/.test(x) && !/@page_/.test(x), 15_000)),
      );
      return;
    }
    if (process.env.PHONE === '1') {
      /* the slide-up ticket with a logged-in user: buy, 1-Tap, sell */ const ms = (
          await (await fetch(`${BASE}/api/config`)).json()
        ).markets.filter((m) => m.group === 'politics' && m.open),
        q0 = ms.find((m) => m.set && ms.filter((x) => x.set?.key === m.set.key).length > 1) ?? ms[0],
        m = await page({ width: 390, height: 844 }, true, true, '/' + q0.key),
        sheet = m.locator('.sheet.show');
      await until(m, (x) => /\d¢/.test(x) && !/Log in/.test(x), 20_000);
      await sleep(1500);
      await shot(m, 'ph-page');
      await m.locator('.answers .odd.yes:enabled, .barBuy').first().click();
      await sleep(700);
      check(
        'phone: the sheet opens with an amount',
        (await m.locator('#amount').isVisible()) && (await sheet.count()) === 1,
      );
      await m.locator('#amount').fill('25');
      await sleep(400);
      await shot(m, 'ph-amount');
      const z = await m.locator('.trade-button').boundingBox();
      check(
        'phone: the buy button is on the screen',
        !!z && z.y + z.height <= 844,
        z && `${Math.round(z.y + z.height)}`,
      );
      await m.locator('.increments .chip').first().click();
      check('phone: +$1 adds to the amount', (await m.locator('#amount').inputValue()) === '26');
      await m.locator('.trade-button').click();
      const t = await until(m, (x) => /Bought [\d.,]+ /.test(x), 25_000);
      check('phone: the purchase works', !!t, t?.match(/Bought.*shares/)?.[0]);
      await sleep(300);
      await shot(m, 'ph-bought');
      await m.locator('.trade-tabs button', { hasText: 'Sell' }).click();
      await sleep(400);
      await m.locator('.increments .chip', { hasText: 'Max' }).click();
      await sleep(400);
      await shot(m, 'ph-sell');
      await m.locator('.trade-button').click();
      const u = await until(m, (x) => /Sold [\d.,]+ /.test(x), 25_000);
      check('phone: the sale works', !!u, u?.match(/Sold.*shares/)?.[0]);
      await m.locator('.trade-tabs button', { hasText: 'Buy' }).click();
      await m.getByRole('button', { name: 'Switch to 1-Tap' }).click();
      await sleep(400);
      check('phone: 1-Tap is still there', await m.locator('.quick-buttons button').first().isVisible());
      await shot(m, 'ph-tap');
      await m.locator('.closeBet').first().click();
      await sleep(300);
      check('phone: the handle closes the sheet', (await sheet.count()) === 0);
      check('phone: nothing sticks out', (await m.evaluate(() => document.documentElement.scrollWidth)) <= 390);
      return;
    }
    const list = (await (await fetch(`${BASE}/api/config`)).json()).markets.filter(
        (m) => m.kind === 'event' && m.open && !m.playing,
      ),
      byHot = list.filter((m) => m.group === 'sports' && m.line === undefined).sort((a, b) => a.hot - b.hot),
      game =
        byHot.find((m) => m.names[0] !== 'Yes' && list.some((x) => x.line !== undefined && x.set.key === m.set.key)) ??
        byHot.find((m) => m.names[0] !== 'Yes'),
      spread = game && list.find((x) => x.line !== undefined && x.set.key === game.set.key),
      match = byHot.find((m) => m.names[0] === 'Yes'),
      pol = list.filter((m) => m.group === 'politics'),
      topic = pol.find((m) => pol.filter((x) => x.set.key === m.set.key).length > 1) ?? pol[0],
      day2 = topic && pol.find((m) => m.key !== topic.key && m.set.key === topic.set.key);
    let bought = 0;
    const spent = [];
    p.on('requestfinished', (q) => {
      const u = new URL(q.url()).pathname,
        z = q.timing();
      if (/^\/api\/(orders|me)$/.test(u)) spent.push(`${u.slice(5)} ${Math.round(z.responseStart)}`);
    });
    const buySell = async (what, sel) => {
      let t = null,
        at = 0;
      for (let i = 0; i < 4 && !t; i++) {
        at = Date.now();
        await p.locator('.quick-buttons button').nth(1).click();
        t = await until(
          p,
          (x) => /Bought [\d.,]+ /.test(x),
          25_000,
        ); /* a second click while the first one is on its way would buy twice */
      }
      check(`${what}: 1-Tap $25 buys`, !!t, `${t?.match(/Bought.*shares/)?.[0]} after ${Date.now() - at} ms`);
      if (t) bought++;
      await shot(p, `t-${sel}-bought`);
      await p.locator('.trade-tabs button', { hasText: 'Sell' }).click();
      /* 40%: ten cheap shares are worth less than the minimum order */ await p
        .locator('#amount')
        .fill(String(Math.floor(Number((t?.match(/Bought ([\d.,]+)/) ?? [])[1]?.replace(/,/g, '') ?? 0) * 0.4)));
      t = null;
      for (let i = 0; i < 4 && !t; i++) {
        at = Date.now();
        await p.locator('#manualPanel .trade-button').click();
        t = await until(p, (x) => /Sold [\d.,]+ /.test(x), 25_000);
      }
      check(`${what}: selling works`, !!t, `${t?.match(/Sold.*shares/)?.[0]} after ${Date.now() - at} ms`);
      if (t) bought++;
      await p.locator('.trade-tabs button', { hasText: 'Buy' }).click();
    };
    if (process.env.LONG === '1') {
      const long = (await (await fetch(`${BASE}/api/config`)).json()).markets.filter((m) => m.lengthS > 300);
      check('rounds of one hour and one day are listed', long.length === 4, long.map((m) => m.key).join(' '));
      for (const m of long) {
        const word = m.lengthS === 3600 ? '1 hour' : '1 day';
        await p.goto(new URL('/' + m.key, BASE).href);
        await until(p, (x) => /Order book/.test(x) && /\d¢/.test(x), 20_000);
        const x = await text(p);
        check(
          `${m.key}: the page names the length`,
          (await p.locator('h1').innerText()).includes(word) && !/5 minutes/.test(x),
          await p.locator('.cryptoTitle small').innerText(),
        );
        /* the side that is ahead: there is always somebody who buys it back */ const pr = (
          await p.locator('.outcomes .outcome').allInnerTexts()
        ).map((q) => Number(q.match(/([\d.]+)¢/)?.[1] ?? 0));
        if (Math.min(...pr) < 0.03 * 100) {
          check(`${m.key}: NOT TRADED, the round is nearly decided`, false, pr.join(' / '));
          continue;
        }
        await p
          .locator('.outcomes .outcome')
          .nth(pr[1] > pr[0] ? 1 : 0)
          .click();
        await buySell(m.key, m.key);
      }
      await p.locator('.wallet').click();
      await sleep(4000);
      const y = await text(p);
      check('the portfolio names the length', y.includes('1 hour') && y.includes('1 day'));
      await shot(p, 't-portfolio');
      {
        /* every accepted order left a signed receipt on this device, and the activity shows it */ const kept =
          await p.evaluate(() => JSON.parse(localStorage.getItem('nostrax-receipts') ?? '[]'));
        check(
          'a receipt for every trade is on this device',
          kept.length >= bought &&
            kept.every((q) => /^[0-9a-f]{128}$/.test(q.sig) && q.entry > 0 && q.fills.length > 0),
          `${kept.length} receipts`,
        );
        console.log(`RECEIPTS ${JSON.stringify(kept)}`);
        await p.getByRole('button', { name: 'Activity', exact: true }).click();
        await sleep(1500);
        check(
          'the activity shows the receipt numbers',
          kept.every((q) => true) && (await text(p)).includes(`Receipt #${kept.at(-1)?.entry}`),
        );
        await shot(p, 't-activity');
      }
      await p.goto(new URL('/crypto', BASE).href);
      await until(p, (x) => /\d¢/.test(x), 20_000);
      await sleep(1500);
      await shot(p, 't-crypto');
      for (const u of ['/crypto', '/btc-1d']) {
        const m = await page({ width: 390, height: 844 }, false, false, u);
        await until(m, (x) => /\d¢/.test(x), 20_000);
        await sleep(1500);
        check(`phone ${u}: fits the width`, (await m.evaluate(() => document.documentElement.scrollWidth)) <= 390);
        await shot(m, `t-phone${u.replace('/', '-')}`);
      }
      console.log(`     trades made: ${bought}`);
      console.log(`     answer times (ms): ${spent.join(', ')}`);
      return;
    }
    for (const [what, m] of [
      ['game', game],
      ['Yes/No match', match],
    ]) {
      if (!m) {
        check(`${what}: NOT TESTED, none is listed`, false);
        continue;
      }
      await p.goto(new URL('/sports', BASE).href);
      await until(p, (x) => /Starts [A-Z]/.test(x) && /\d¢/.test(x), 20_000);
      const at = byHot.findIndex((x) => x.key === m.key);
      const line = p.locator('.gameLine').nth(at);
      await line.locator('.odd').nth(1).click();
      await sleep(2500);
      check(
        `${what}: the odds button chooses it for the ticket`,
        (await line.getAttribute('class')).includes('isChosen') &&
          (await line.locator('.odd').nth(1).getAttribute('class')).includes('chosen'),
      );
      await buySell(what, what === 'game' ? 'game' : 'match');
      if (what === 'game') {
        if (!spread) check('spread: NOT TESTED, none is listed', false);
        else {
          await line.locator('.spreadRow .odd').first().click();
          await sleep(2500);
          check(
            'spread: the ticket names the team with its points',
            /[+-]\d+\.5/.test(await p.locator('.cryptoTradeTitle').innerText()),
            (await p.locator('.cryptoTradeTitle').innerText()).replace(/\s+/g, ' '),
          );
          await buySell('spread', 'spread');
          await p.goto(new URL('/' + spread.key, BASE).href);
          await until(p, (x) => /Game Lines/.test(x) && /\d¢/.test(x), 20_000);
          check(
            'spread: its own page shows both markets of the game',
            (await p.locator('.spreadRow').count()) === 1 &&
              /Spread/.test(await p.locator('.linerow').innerText()) &&
              (await p.locator('h1').innerText()) === spread.set.title,
          );
          await shot(p, 't-spread-page');
        }
      }
    }
    if (topic) {
      await p.goto(new URL('/' + topic.key, BASE).href);
      await until(p, (x) => /Order book/.test(x) && /\d¢/.test(x), 20_000);
      await buySell('politics', 'politics');
      if (!day2) check('second date: NOT TESTED, no question has two', false);
      else {
        const rows = await p.locator('.partsList .partRow').count();
        check(
          'all dates of the question are listed',
          rows === pol.filter((m) => m.set.key === topic.set.key).length &&
            (await p.locator('h1').innerText()) === topic.set.title,
          `${rows}`,
        );
        await p.locator('.partsList .partRow', { hasText: day2.set.part }).first().locator('.odd').nth(1).click();
        await until(p, () => new URL(p.url()).pathname === '/' + day2.key, 8000);
        await sleep(2000);
        check(
          'a click opens the other date with the chosen side',
          (await p.locator('.partsList .isChosen').innerText()).includes(day2.set.part) &&
            (await p.locator('.partsList .isChosen .odd').nth(1).getAttribute('class')).includes('chosen'),
        );
        await buySell('second date', 'date');
      }
    } else check('politics: NOT TESTED, none is listed', false);
    await p.locator('.wallet').click();
    await sleep(3000);
    const y = await text(p);
    check(
      'the portfolio shows all positions',
      [game, match, topic, spread, day2].filter(Boolean).every((m) => y.includes(m.title.slice(0, 18))),
    );
    await shot(p, 't-portfolio');
    console.log(`     trades made: ${bought}`);
    console.log(`     answer times (ms): ${spent.join(', ')}`);
  });
  console.log(`PAGE TEST END: ${ok} ok, ${bad} failed`);
  await b.close();
  setTimeout(() => process.exit(0), 20 * 60_000);
  await new Promise(() => undefined);
}
await step('one tap', async () => {
  await room(225);
  /* early in a round: later one side can be worth almost nothing and then nobody buys it */ let t = null;
  for (let i = 0; i < 4 && !t; i++) {
    await p.locator('.quick-buttons button').nth(1).click();
    t = await until(p, (x) => /Bought [\d.,]+ (BTC|Up)/.test(x), 6000);
  }
  check('1-Tap $25 buys', !!t, t?.match(/Bought.*shares/)?.[0]);
  await shot(p, '5-bought');
});
await step('sell', async () => {
  await p.locator('.trade-tabs button', { hasText: 'Sell' }).click();
  /* 40% of the shares: a fixed number can be worth less than the minimum order of one dollar */ const own = Number(
    ((await p.locator('#manualPanel').innerText()).match(/([\d.,]+) shares/) ?? [])[1]?.replace(/,/g, ''),
  );
  await p.locator('#amount').fill(String(Math.max(1, Math.floor(own * 0.4))));
  let t = null;
  for (let i = 0; i < 4 && !t; i++) {
    await p.locator('#manualPanel .trade-button').click();
    t = await until(p, (x) => /Sold [\d.,]+ (BTC|Up)/.test(x), 6000);
  }
  check('selling before the end works', !!t, t?.match(/Sold.*shares/)?.[0]);
});
let unsold = false;
await step('sell all', async () => {
  await sleep(2500);
  await p.getByRole('button', { name: 'Max', exact: true }).click();
  const v = Number(await p.locator('#amount').inputValue());
  const have = Number(
    ((await p.locator('#manualPanel').innerText()).match(/([\d.,]+) shares/) ?? [])[1]?.replace(/,/g, ''),
  );
  check('Max fills in all shares', v > 0 && Math.abs(v - have) < 0.01, `${v} of ${have}`);
  let t = null;
  const go = p.locator('#manualPanel .trade-button');
  for (let k = 0; k < 20 && !(await go.isEnabled()); k++) await sleep(500);
  if (!(await go.isEnabled())) {
    const why = (await p.locator('#manualPanel').innerText()).match(/.*(offers|market is closed|closed).*/i)?.[0];
    unsold = true;
    check('NOT SOLD, nobody buys this side now: the page says so', !!why, why);
  } else {
    for (let i = 0; i < 4 && !t; i++) {
      await go.click({ timeout: 8000 });
      t = await until(p, (x) => /Sold [\d.,]+ (BTC|Up)/.test(x), 6000);
    }
    check(
      'and sells them all',
      !!t && !!(await until(p, (x) => /\n0(\.0+)? shares/.test(x), 6000)),
      t?.match(/Sold.*shares/)?.[0],
    );
  }
  await p.locator('.trade-tabs button', { hasText: 'Buy' }).click();
  let u = null;
  for (let i = 0; i < 4 && !u; i++) {
    await p.locator('.quick-buttons button').nth(1).click();
    u = await until(p, (x) => /Bought [\d.,]+ (BTC|Up)/.test(x), 6000);
  }
  check('buying again works', !!u);
});
await step('market switch', async () => {
  const tabs = p.locator('.cryptoOther button'),
    n = await tabs.count();
  check('other markets are listed', n >= 1, `${n}`);
  const here = (await p.locator('h1').innerText()).trim();
  await tabs.first().click();
  const other2 = await until(p, (x) => /Order book/.test(x), 15_000);
  check(
    'another market opens with its own address and prices',
    !!other2 && (await p.locator('h1').innerText()).trim() !== here && new URL(p.url()).pathname !== PATH,
  );
  await shot(p, '5a-other-market');
  check('shares of the first market are not offered there', !/Bought/.test(await text(p)));
  await p.goBack();
  check(
    'back returns to the first market',
    !!(await until(p, (x) => x.includes(here.split('\n')[0].slice(0, 6)), 8000)) &&
      new URL(p.url()).pathname === PATH &&
      (await p.locator('h1').innerText()).trim() === here,
  );
  await sleep(1500);
});
// sports or politics (EVENT = a word of its title): only when the server lists one
if (process.env.EVENT && process.env.EVENT !== '-')
  await step('sports or politics', async () => {
    const tab = p.locator('.cryptoOther button').filter({ hasText: process.env.EVENT }).first();
    await tab.click();
    const t = await until(p, (x) => /Order book/.test(x) && /Trading ends/i.test(x) && /\d¢/.test(x), 15_000);
    check('a sports or politics market opens with prices', !!t);
    const y = await text(p);
    check(
      'its page says who decides',
      /NOT read from an oracle/.test(y) && /our own key/.test(y) && !/predict\.?fun/i.test(y),
    );
    check('no round buttons there', (await p.locator('.roundRail').count()) === 0);
    await shot(p, '5c-event');
    await p.locator('.trade-tabs button', { hasText: 'Buy' }).click();
    let b1 = null;
    for (let i = 0; i < 4 && !b1; i++) {
      await p.locator('.quick-buttons button').nth(1).click();
      b1 = await until(p, (x) => /Bought [\d.,]+ /.test(x), 6000);
    }
    check('buying there works', !!b1, b1?.match(/Bought.*shares/)?.[0]);
    await p.locator('.trade-tabs button', { hasText: 'Sell' }).click();
    await p.locator('#amount').fill('10');
    let s1 = null;
    for (let i = 0; i < 4 && !s1; i++) {
      await p.locator('#manualPanel .trade-button').click();
      s1 = await until(p, (x) => /Sold [\d.,]+ /.test(x), 6000);
    }
    check('selling there works', !!s1, s1?.match(/Sold.*shares/)?.[0]);
    await sleep(1500);
    await shot(p, '5d-event-traded');
    const own = p.url();
    await p.reload();
    check(
      'its address can be opened directly',
      !!(await until(p, (x) => /Order book/.test(x) && /Trading ends/i.test(x), 20_000)) && p.url() === own,
    );
    await p.goto(new URL(PATH, own).href);
    await until(p, (x) => /Order book/.test(x), 20_000);
    await p.locator('.trade-tabs button', { hasText: 'Sell' }).click();
  });
await step('rename', async () => {
  await p.locator('.wallet').click();
  await p.getByRole('button', { name: 'Change username' }).click();
  await p.locator('#username').fill(`new_${run}`);
  await shot(p, '5b-rename');
  await p.getByRole('button', { name: 'Save' }).click();
  check(
    'the username can be changed',
    !!(await until(p, (x) => /Username changed/.test(x) && x.includes(`new_${run}`), 8000)),
  );
  await p.locator('.back').click();
  check(
    'back leads to the market',
    !!(await until(p, (x) => /Order book/.test(x), 5000)) && new URL(p.url()).pathname === PATH,
  );
});
await step('limit', async () => {
  await p.locator('.trade-tabs button', { hasText: 'Buy' }).click();
  await p.locator('.select-wrap select').selectOption('Limit');
  await p.locator('#limitPrice').fill('1');
  await p.locator('#amount').fill('200');
  await p.locator('#manualPanel .trade-button').click();
  check('limit order is placed', !!(await until(p, (x) => /Limit order placed/.test(x), 8000)));
  await p.locator('.wallet').click();
  check(
    'portfolio is a page with its own address',
    new URL(p.url()).pathname === '/portfolio' && !(await p.locator('dialog[open]').count()),
  );
  check(
    'portfolio: totals and profit chart',
    !!(await until(p, (x) => /Joined [A-Z][a-z]{2} 20\d\d/.test(x) && /Positions value/.test(x), 8000)) &&
      (await p.locator('.profit-chart polyline').count()) === 1,
  );
  check(
    'portfolio: position with average price and value',
    !!(await until(p, (x) => new RegExp(YES + '[\\s\\S]*[\\d.]+¢\\s+[\\d.]+¢\\s+\\$[\\d.]+').test(x), 6000)),
  );
  await shot(p, '6-portfolio');
  await p.getByLabel('Search positions').fill(other);
  check('search filters', !!(await until(p, (x) => /No positions found/.test(x), 3000)));
  await p.getByLabel('Search positions').fill('');
  await p.getByRole('button', { name: '1W', exact: true }).click();
  await p.getByRole('button', { name: 'Closed', exact: true }).click();
  await until(p, (x) => /RESULT|Result/.test(x), 3000);
  await p.locator('.page-tabs button', { hasText: 'Open orders' }).click();
  await until(p, (x) => /200 shares/.test(x), 6000);
  await shot(p, '6b-orders');
  await p.locator('tr', { hasText: '200 shares' }).getByRole('button', { name: 'Cancel' }).click();
  check('and can be cancelled', !!(await until(p, (x) => /Order canceled/.test(x) && /No open orders/.test(x), 8000)));
  await p.locator('.page-tabs button', { hasText: 'Activity' }).click();
  const seen = await until(
    p,
    (x) =>
      (x.match(new RegExp('^' + YES + '$', 'gm')) ?? []).length >= (unsold ? 3 : 4) &&
      /Sell/.test(x) &&
      /Buy/.test(x) &&
      /View/.test(x),
    8000,
  );
  check('activity lists the trades with their Stellar link', !!seen);
  await shot(p, '6c-activity');
  await p.goBack();
  await menu(p, 'More pages', 'Leaderboard');
  check('leaderboard opens', !!(await until(p, (x) => /Ranked by profit/.test(x) && !/Loading/.test(x), 8000)));
  await shot(p, '7-leaderboard');
  check('leaderboard is a page with its own address', new URL(p.url()).pathname === '/leaderboard');
  await p.reload();
  check(
    'a page can be opened directly, still logged in',
    !!(await until(p, (x) => /Ranked by profit/.test(x) && x.includes(`@new_${run}`), 15_000)),
  );
  await p.goBack();
  check('the back button works', !!(await until(p, (x) => /Order book/.test(x), 15_000)));
});
await step('phone', async () => {
  const m = await page({ width: 390, height: 844 }, true, true);
  await until(m, (x) => /Order book/.test(x) && /\d¢/.test(x), 20_000);
  const w = await m.evaluate(() => document.documentElement.scrollWidth);
  check('phone: nothing sticks out sideways', w <= 390, `width ${w}`);
  await shot(m, '8-phone');
  if (left() > 75) {
    await m.locator('.barBuy').first().click();
    await sleep(500);
    await m.getByRole('button', { name: 'Switch to 1-Tap' }).click();
    let t = null;
    const five = m.locator('.quick-buttons button').first(),
      side = async () => {
        for (let k = 0; k < 20; k++) {
          for (const j of [0, 1]) {
            await m.locator('.sheet .outcome').nth(j).click();
            await sleep(150);
            if (await five.isEnabled()) return j;
          }
          await sleep(1000);
        }
        return -1;
      };
    /* an almost decided round has offers for one side only: buy the side that is offered */ const j = await side();
    console.log(`phone: side ${j}, ${(await m.locator('.sheet').innerText()).replace(/\s+/g, ' ').slice(0, 260)}`);
    for (let i = 0; i < 6 && !t; i++) {
      if ((await side()) < 0) continue;
      await five.click({ timeout: 4000 }).catch(() => {});
      t = await until(m, (x) => /Bought [\d.,]+ \w+ shares/.test(x), 6000);
    }
    check('phone: 1-Tap $5 buys', !!t, t?.match(/Bought.*shares/)?.[0]);
    await shot(m, '9-phone-ticket');
    await m.locator('.closeBet').first().click();
    await m.locator('.wallet').click();
    await sleep(1500);
    check('phone: portfolio fits', (await m.evaluate(() => document.documentElement.scrollWidth)) <= 390);
    await shot(m, '9b-phone-portfolio');
  }
  await m.context().close();
});
await step('result', async () => {
  const t = await until(p, (x) => /Your result: [+-]?\$|Your result: \+?-?\$/.test(x), 330_000 + 90_000);
  check('the result of the round appears by itself', !!t, t?.match(/.*Your result.*/)?.[0]);
  await shot(p, '10-result');
  await p.locator('.wallet').click();
  await p.getByRole('button', { name: 'Closed', exact: true }).click();
  check(
    'the finished round is in the portfolio',
    !!(await until(p, (x) => /(BTC|SOL) won|Tie|^(Up|Down)$/m.test(x) && /(BTC|Up) bought/.test(x), 8000)),
  );
  await sleep(1500);
  await shot(p, '11-portfolio-closed');
});
const own = errors.filter((x) => !/privy|walletconnect|favicon|Failed to load resource/i.test(x));
check('no errors inside the page', own.length === 0, [...new Set(own)].slice(0, 3).join(' | '));
if (errors.length > own.length) console.log('     other messages:', [...new Set(errors)].slice(0, 5).join(' | '));
console.log(`PAGE TEST END: ${ok} ok, ${bad} failed`);
await b.close();
setTimeout(() => process.exit(0), 20 * 60_000);
