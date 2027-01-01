import pg from 'pg';

/** Exactly one lifecycle runner (the process that creates markets automatically) may operate per database. The lock is a Postgres session advisory lock held on a
 *  dedicated connection for the whole life of the process: it is released by the database itself if the process dies or loses its connection, so a crashed runner can
 *  be restarted at once and two runners can never overlap, no matter which supervisor or shell started them. */
const LOCK_KEY = 'pm-lifecycle-runner';
export interface RunnerLock {
  release(): Promise<void>;
}

/** Returns the held lock, or null when another runner already holds it. */
export async function acquireRunnerLock(
  connectionString: string,
  onLost?: () => void,
  key: string = LOCK_KEY,
): Promise<RunnerLock | null> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  const r = await client.query('SELECT pg_try_advisory_lock(hashtext($1)::bigint) AS ok', [key]);
  if (!r.rows[0].ok) {
    await client.end();
    return null;
  }
  // if the session dies the database drops the lock: the runner must stop at once (a supervisor then restarts it and it re-acquires or exits)
  let released = false;
  const lost = () => {
    if (!released) onLost?.();
  };
  client.on('error', lost);
  client.on('end', lost);
  return {
    release: async () => {
      released = true;
      try {
        await client.query('SELECT pg_advisory_unlock(hashtext($1)::bigint)', [key]);
      } finally {
        await client.end();
      }
    },
  };
}

/** Phase 4.4 (F-75): exactly ONE order-entry service process may own a journal directory + settlement queue. Two processes appending to the same hash-chained journals corrupt them (observed in a drill). */
export const ORDER_ENTRY_LOCK = 'pm-orderentry-service';
