// Runs the check beside the page, so that the page stays usable.
import { Buffer } from 'buffer';
import { check, LIMITS, type RecordInfo } from '../../src/check/check.js';
import type { Receipt } from '../../src/check/receipt.js';
const post = (globalThis as unknown as { postMessage(x: unknown): void }).postMessage.bind(globalThis);
addEventListener('message', (e) => {
  const { roundId, receipts, horizon } = (e as MessageEvent).data as {
    roundId: string;
    receipts: Receipt[];
    horizon: string;
  };
  void (async () => {
    if (!/^[0-9a-f]{64}$/.test(roundId)) throw new Error('This is not the number of a round.');
    const a = await fetch(`/api/rounds/${roundId}/record`),
      info = (await a.json()) as { ok: boolean; message?: string; record: RecordInfo };
    if (!info.ok) throw new Error(info.message ?? 'The record could not be read.');
    if (info.record.roundId !== roundId) throw new Error('The server sent another market.');
    post({ info: info.record });
    const b = await fetch(`/api/rounds/${roundId}/record.jsonl`);
    if (!b.ok) throw new Error('The record could not be read.');
    const tx = async (h: string) => {
      const r = await fetch(`${horizon}/transactions/${h}`);
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`answer ${r.status}`);
      const x = (await r.json()) as { successful: boolean; envelope_xdr: string };
      return { ok: x.successful, body: Buffer.from(x.envelope_xdr, 'base64').toString('hex') };
    };
    let last = 0;
    post({
      report: await check({
        info: info.record,
        record: await b.text(),
        receipts,
        tx,
        progress: (done, all, what) => {
          const n = Date.now();
          if (n - last > 100) {
            last = n;
            post({ done, all, what });
          }
        },
      }),
      limits: LIMITS,
    });
  })().catch((x) => post({ error: (x as Error).message }));
});
