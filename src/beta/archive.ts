// Order journals of finished markets are compressed: the bots renew their offers all the time, so the journals of a few days fill the disk, and without disk space no order can be accepted.
// Nothing is lost: the packed file is unpacked and compared before the original is removed, and a market that is opened again gets its journal back first.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createGunzip, createGzip, gunzipSync } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Writable } from 'node:stream';
import type { Readable } from 'node:stream';
const NAME = /^([0-9a-f]{64})\.jsonl$/;
const digest = async (from: Readable, through?: NodeJS.ReadWriteStream): Promise<string> => {
  const h = createHash('sha256'),
    sink = new Writable({
      write(c, _e, ok) {
        h.update(c as Buffer);
        ok();
      },
    });
  if (through) await pipeline(from, through, sink);
  else await pipeline(from, sink);
  return h.digest('hex');
};
/** Packs one file. false = it changed meanwhile and stays as it is. */
export async function pack(file: string, still: () => boolean = () => true): Promise<boolean> {
  const gz = `${file}.gz`,
    tmp = `${gz}.tmp`,
    a = fs.statSync(file);
  await pipeline(fs.createReadStream(file), createGzip({ level: 6 }), fs.createWriteStream(tmp));
  const [x, y] = await Promise.all([
    digest(fs.createReadStream(file)),
    digest(fs.createReadStream(tmp), createGunzip()),
  ]);
  const b = fs.statSync(file);
  if (x !== y || a.size !== b.size || a.mtimeMs !== b.mtimeMs || !still()) {
    fs.rmSync(tmp, { force: true });
    return false;
  }
  const fd = fs.openSync(tmp, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, gz);
  fs.unlinkSync(file);
  fs.rmSync(`${file}.state`, { force: true }); // saved state of the order book (clob/checkpoint.ts)
  return true;
}
/** Before a market is opened: its packed journal must be there again, otherwise it would start with an empty one. */
export function unpack(file: string): void {
  if (fs.existsSync(file) || !fs.existsSync(`${file}.gz`)) return;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, gunzipSync(fs.readFileSync(`${file}.gz`)), { flush: true });
  fs.renameSync(tmp, file);
}
export interface Packed {
  files: number;
  before: number;
  after: number;
}
/** Packs the journals of all markets that are not open (`busy`) and were not written to for `minAgeMs`. */
export async function packFinished(
  dirs: readonly string[],
  busy: (id: string) => boolean,
  o: { minAgeMs?: number; now?: () => number; pauseMs?: number } = {},
): Promise<Packed> {
  const out: Packed = { files: 0, before: 0, after: 0 },
    now = o.now ?? Date.now;
  for (const d of dirs)
    for (const f of fs.existsSync(d) ? fs.readdirSync(d) : []) {
      const id = NAME.exec(f)?.[1],
        file = path.join(d, f);
      if (!id || busy(id)) continue;
      const s = fs.statSync(file);
      if (now() - s.mtimeMs < (o.minAgeMs ?? 3_600_000)) continue;
      if (await pack(file, () => !busy(id))) {
        out.files++;
        out.before += s.size;
        out.after += fs.statSync(`${file}.gz`).size;
      }
      if (o.pauseMs) await new Promise((r) => setTimeout(r, o.pauseMs));
    }
  return out;
}
/** used and total space of the disk in MB, and the free part (0..1) */
export function disk(dir: string): { used: number; total: number; free: number } {
  const s = fs.statfsSync(dir),
    mb = (n: number) => Math.round((n * s.bsize) / 1e6);
  return { used: mb(s.blocks - s.bfree), total: mb(s.blocks), free: s.blocks ? s.bavail / s.blocks : 1 };
}
