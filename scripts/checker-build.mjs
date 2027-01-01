// Bundles the public checker for the browser: the same matching program as on the server, with small stand-ins for node:crypto and Buffer. usage: node scripts/checker-build.mjs <out file> [entry]
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const buildChecker = (outfile, entry = 'web/check/worker.ts', format = 'iife') =>
  build({
    absWorkingDir: root,
    entryPoints: [entry],
    outfile,
    bundle: true,
    minify: format === 'iife',
    format,
    target: 'es2022',
    platform: 'browser',
    logLevel: 'error',
    alias: { 'node:crypto': path.join(root, 'web/check/crypto.ts') },
    inject: [path.join(root, 'web/check/buffer.ts')],
  });
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await buildChecker(path.resolve(process.argv[2] ?? 'web/dist/checker.js'), process.argv[3]);
