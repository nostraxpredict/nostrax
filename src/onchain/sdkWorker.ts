// Worker-thread entry of WorkerTransport: owns one SdkTransport. Keys arrive through workerData and stay in memory.
import { parentPort, workerData } from 'node:worker_threads';
import { SdkTransport } from './sdkTransport.js';
import { ContractError } from './stellarCli.js';
import { SubmissionError } from '../clob/transport.js';
import { redact } from '../redact.js';
import type { WireError, WorkerCfg, WorkerReq, WorkerRes } from './workerTransport.js';
const { keys, ...cfg } = workerData as WorkerCfg;
const t = new SdkTransport({ ...cfg, ...(keys ? { keySource: (n: string) => keys[n] } : {}) });
const wire = (e: unknown): WireError =>
  e instanceof SubmissionError
    ? {
        t: 'submission',
        code: e.name2,
        msg: e.message,
        outcome: e.outcome,
        ...(e.sentAtMs !== undefined ? { sentAtMs: e.sentAtMs } : {}),
      }
    : e instanceof ContractError
      ? { t: 'contract', code: e.code, name2: e.name2, msg: e.message }
      : { t: 'other', msg: redact(e).slice(0, 200) };
parentPort!.on('message', (m: WorkerReq) => {
  if (m.op === 'registerListed') {
    t.registerListed(m.market, m.rules);
    return;
  }
  void (async () => {
    const n0 = t.timings.length;
    const mine = () => (m.op === 'settleBatch' ? t.timings.slice(n0).find((x) => x.slot === m.slot) : undefined);
    let r: WorkerRes;
    try {
      const value = m.op === 'settleBatch' ? await t.settleBatch(m.slot, m.fills) : await t.fillUsed(m.fillId);
      const timing = mine();
      r = { id: m.id, ok: true, value, stats: { ...t.stats }, ...(timing ? { timing } : {}) };
    } catch (e) {
      const timing = mine();
      r = { id: m.id, ok: false, err: wire(e), stats: { ...t.stats }, ...(timing ? { timing } : {}) };
    }
    parentPort!.postMessage(r);
  })();
});
