import { describe, it, expect } from 'vitest';
import { acquireRunnerLock } from '../../src/lifecycle/runnerLock.js';

const url = process.env['TEST_DATABASE_URL']!;
describe('single lifecycle runner lock', () => {
  it('a second runner cannot start while the first holds the lock, and can after it is released', async () => {
    const first = await acquireRunnerLock(url);
    expect(first).not.toBeNull();
    expect(await acquireRunnerLock(url)).toBeNull();
    expect(await acquireRunnerLock(url)).toBeNull();
    await first!.release();
    const again = await acquireRunnerLock(url);
    expect(again).not.toBeNull();
    await again!.release();
  });
  it('the lock disappears when the holder connection dies (crashed runner can be restarted)', async () => {
    const first = await acquireRunnerLock(url);
    expect(first).not.toBeNull();
    // simulate a crash: drop the session without unlocking
    const c = first as unknown as { release: () => Promise<void> };
    void c;
    const pg = (await import('pg')).default;
    const killer = new pg.Client({ connectionString: url });
    await killer.connect();
    await killer.query(
      `SELECT pg_terminate_backend(l.pid) FROM pg_locks l WHERE l.locktype = 'advisory' AND l.pid <> pg_backend_pid()`,
    );
    await killer.end();
    await new Promise((r) => setTimeout(r, 300));
    const next = await acquireRunnerLock(url);
    expect(next).not.toBeNull();
    await next!.release();
  });
});
