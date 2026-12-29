// Runs Reflector's own collector in a separate thread, so that a slow exchange or a fault there can never touch trading. In: {id, from, count}; out: per minute, coin and exchange [dollars, coins].
const { parentPort } = require('node:worker_threads'); const Connector = require('./reflector-connector/src/index.js'); const c = new Connector(); const COINS = ['BTC', 'ETH', 'SOL'];
parentPort.on('message', async ({ id, from, count }) => {
  try { const m = await c.getPriceData({ assets: COINS, baseAsset: 'USD', from, period: 60, count, options: { deadline: 20_000 } });
    parentPort.postMessage({ id, minutes: m.map((slot, i) => { const ex = {}; slot.forEach((list, k) => { ex[COINS[k]] = {}; for (const d of list) if (d.volume > 0n && d.quoteVolume > 0n) { const o = ex[COINS[k]][String(d.source).split(' ')[0]] ??= [0, 0]; const [usd, coin] = d.volume > d.quoteVolume ? [d.volume, d.quoteVolume] : [d.quoteVolume, d.volume]; o[0] += Number(usd); o[1] += Number(coin); } }); return { t: from + i * 60, ex }; }) });
  } catch (e) { parentPort.postMessage({ id, error: String(e && e.message).slice(0, 160) }); }
});
