import { parentPort } from 'node:worker_threads';
const stats = {};
const listed = new Set();
parentPort.on('message', (m) => {
  if (m.op === 'registerListed') {
    listed.add(m.market);
    return;
  }
  if (m.slot === 'listed') return parentPort.postMessage({ id: m.id, ok: true, value: [...listed], stats });
  if (m.op === 'fillUsed') return parentPort.postMessage({ id: m.id, ok: true, value: m.fillId === 'used', stats });
  if (m.slot === 'die') process.exit(7);
  if (m.slot === 'hang') return;
  const bad = {
    notsent: { t: 'submission', code: 'Sdk:Rpc', msg: 'x', outcome: 'not-submitted' },
    unknown: { t: 'submission', code: 'Sdk:ConfirmTimeout', msg: 'x', outcome: 'unknown', sentAtMs: 5 },
    contract: { t: 'contract', code: 12, name2: 'PriceLimit', msg: 'x' },
    other: { t: 'other', msg: 'boom' },
  }[m.slot];
  parentPort.postMessage(
    bad
      ? { id: m.id, ok: false, err: bad, stats }
      : { id: m.id, ok: true, value: { txHash: 'h' + m.fills.length, qty: m.fills[0]?.qty }, stats },
  );
});
