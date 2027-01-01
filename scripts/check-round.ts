// Checks a finished market from your own computer: npx tsx scripts/check-round.ts <web address of the server> <round id> [file with receipts]
import fs from 'node:fs';
import { check, LIMITS, type RecordInfo } from '../src/check/check.js';
const [base, id, file] = process.argv.slice(2);
if (!base || !/^[0-9a-f]{64}$/.test(id ?? '')) {
  console.error('usage: npx tsx scripts/check-round.ts <web address> <round id> [receipts.json]');
  process.exit(2);
}
const x = (await (await fetch(`${base}/api/rounds/${id}/record`)).json()) as {
  ok: boolean;
  message?: string;
  record: RecordInfo;
};
if (!x.ok) {
  console.error(x.message);
  process.exit(1);
}
if (x.record.roundId !== id) {
  console.error('the server sent another market');
  process.exit(1);
}
const r = await fetch(`${base}/api/rounds/${id}/record.jsonl`);
if (!r.ok) {
  console.error(`record: answer ${r.status}`);
  process.exit(1);
}
const t = Date.now(),
  rep = await check({
    info: x.record,
    record: await r.text(),
    receipts: file ? JSON.parse(fs.readFileSync(file, 'utf8')) : [],
    tx: async (h) => {
      const q = await fetch(`https://horizon-testnet.stellar.org/transactions/${h}`);
      if (q.status === 404) return null;
      if (!q.ok) throw new Error(`answer ${q.status}`);
      const v = (await q.json()) as { successful: boolean; envelope_xdr: string };
      return { ok: v.successful, body: Buffer.from(v.envelope_xdr, 'base64').toString('hex') };
    },
  });
console.log(
  `${x.record.title}, ${new Date(x.record.startS * 1000).toISOString()} to ${new Date(x.record.endS * 1000).toISOString()}`,
);
for (const s of rep.steps) console.log(`${s.ok ? 'OK    ' : 'WRONG '} ${s.name}: ${s.text}`);
console.log(
  `removed by the server: ${JSON.stringify(rep.removed)}; last fingerprint ${rep.lastHash}; ${Date.now() - t} ms`,
);
console.log(`What this can not show: ${LIMITS.join(' ')}`);
console.log(rep.ok ? 'RESULT: everything fits' : 'RESULT: something does not fit');
process.exit(rep.ok ? 0 : 1);
