// Which functions use the processor: records for a while and returns the largest shares as one line of text.
import { Session } from 'node:inspector/promises';
export async function cpuProfile(seconds: number, top = 22): Promise<string> {
  const s = new Session();
  s.connect();
  try {
    await s.post('Profiler.enable');
    await s.post('Profiler.start');
    await new Promise((r) => setTimeout(r, seconds * 1000));
    const { profile: p } = await s.post('Profiler.stop');
    const self = new Map<number, number>();
    (p.samples ?? []).forEach((id, i) => self.set(id, (self.get(id) ?? 0) + (p.timeDeltas?.[i] ?? 0)));
    const parent = new Map<number, number>();
    for (const n of p.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
    const node = new Map(p.nodes.map((n) => [n.id, n])),
      name = (id: number) => {
        const f = node.get(id)!.callFrame;
        return `${f.functionName || '?'}@${f.url.split('/').slice(-1)[0]}:${f.lineNumber + 1}`;
      };
    const own = new Map<string, number>(),
      all = new Map<string, number>();
    let sum = 0;
    for (const [id, us] of self) {
      sum += us;
      own.set(name(id), (own.get(name(id)) ?? 0) + us);
      const seen = new Set<string>();
      for (let x: number | undefined = id; x !== undefined; x = parent.get(x)) seen.add(name(x));
      for (const k of seen) all.set(k, (all.get(k) ?? 0) + us);
    }
    const best = (m: Map<string, number>) =>
      [...m]
        .sort((a, b) => b[1] - a[1])
        .slice(0, top)
        .map(([k, v]) => `${k} ${((100 * v) / sum).toFixed(1)}%`)
        .join(' | ');
    return `own: ${best(own)} || with everything called: ${best(all)}`;
  } finally {
    s.disconnect();
  }
}
