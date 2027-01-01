import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { disk, pack, packFinished, unpack } from '../../src/beta/archive.js';
import { Journal } from '../../src/clob/journal.js';
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pack-')),
  id = (c: string) => c.repeat(64),
  old = (f: string) => fs.utimesSync(f, new Date(Date.now() - 7_200_000), new Date(Date.now() - 7_200_000));
const write = (d: string, i: string, n = 300) => {
  const f = path.join(d, `${i}.jsonl`),
    j = new Journal(f, { noFsync: true });
  for (let k = 0; k < n; k++) j.append({ t: 'TICK', ts: k });
  j.close();
  old(f);
  return f;
};
describe('journals of finished markets are compressed', () => {
  it('packs only finished, quiet markets and loses nothing', async () => {
    const d = dir(),
      a = write(d, id('a')),
      b = write(d, id('b')),
      c = write(d, id('c'));
    fs.utimesSync(c, new Date(), new Date());
    fs.writeFileSync(path.join(d, 'other.txt'), 'x');
    const text = fs.readFileSync(a),
      openB = fs.readFileSync(b);
    const r = await packFinished([d, path.join(d, 'missing')], (x) => x === id('b'));
    expect(r.files).toBe(1);
    expect(r.after).toBeLessThan(r.before);
    expect(fs.existsSync(a)).toBe(false);
    expect(gunzipSync(fs.readFileSync(`${a}.gz`)).equals(text)).toBe(true);
    expect(fs.readFileSync(b).equals(openB)).toBe(true);
    expect(fs.existsSync(c)).toBe(true);
    expect(fs.readdirSync(d).sort()).toEqual(
      [`${id('a')}.jsonl.gz`, `${id('b')}.jsonl`, `${id('c')}.jsonl`, 'other.txt'].sort(),
    );
  });
  it('a market that is opened again has its whole journal, and it goes on from there', async () => {
    const d = dir(),
      f = write(d, id('d'), 50),
      before = Journal.read(f);
    expect(await pack(f)).toBe(true);
    unpack(f);
    const j = new Journal(f, { noFsync: true });
    expect(j.length).toBe(50);
    j.append({ t: 'TICK', ts: 99 });
    j.close();
    const x = Journal.read(f);
    expect(x.events.slice(0, 50)).toEqual(before.events);
    expect(x.events).toHaveLength(51);
    old(f);
    expect(await pack(f)).toBe(true);
    unpack(f);
    expect(Journal.read(f).lastHash).toBe(x.lastHash);
  });
  it('a market that opens while its journal is packed keeps the original', async () => {
    const d = dir(),
      f = write(d, id('e'));
    expect(await pack(f, () => false)).toBe(false);
    expect(fs.readdirSync(d)).toEqual([`${id('e')}.jsonl`]);
  });
  it('an existing journal is never replaced by a packed one; no journal at all stays none', () => {
    const d = dir(),
      f = write(d, id('f'));
    fs.writeFileSync(`${f}.gz`, 'rubbish');
    const t = fs.readFileSync(f);
    unpack(f);
    expect(fs.readFileSync(f).equals(t)).toBe(true);
    const g = path.join(d, `${id('0')}.jsonl`);
    unpack(g);
    expect(fs.existsSync(g)).toBe(false);
  });
  it('reads the space of the disk', () => {
    const x = disk(os.tmpdir());
    expect(x.total).toBeGreaterThan(0);
    expect(x.free).toBeGreaterThanOrEqual(0);
    expect(x.free).toBeLessThanOrEqual(1);
  });
});
