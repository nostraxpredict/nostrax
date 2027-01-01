// Translates the server into plain JavaScript before it is put online, so that a start does not have to do it (about 4 of 8 seconds of a restart). usage: node scripts/server-build.mjs <out folder> <entry>...
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
const [out, ...entries] = process.argv.slice(2);
await build({
  // the two helper programs are started from files next to the server (src/onchain/workerTransport.ts, src/oracle/feeds.ts)
  entryPoints: [...entries, 'src/onchain/sdkWorker.ts'],
  outdir: out,
  entryNames: '[name]',
  bundle: true,
  packages: 'external',
  platform: 'node',
  format: 'esm',
  target: 'node22',
  logLevel: 'warning',
});
fs.cpSync('src/oracle/reflector-connector', path.join(out, 'reflector-connector'), { recursive: true });
fs.copyFileSync('src/oracle/collector.worker.cjs', path.join(out, 'collector.worker.cjs'));
