import type { Pool } from 'pg';
import type { LockStore } from './service.js';

/** Postgres-backed withdrawal locks (table prov_withdrawal_locks). put() resolves only after the row is committed. */
export class PgLockStore implements LockStore {
  constructor(private readonly pool: Pool) {}
  async put(accountId: string, id: string, amount: bigint, untilMs: number): Promise<void> {
    await this.pool.query(
      `INSERT INTO prov_withdrawal_locks (id, account_id, amount, until_ms) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO UPDATE SET amount=EXCLUDED.amount, until_ms=EXCLUDED.until_ms`,
      [id, accountId, amount.toString(), untilMs],
    );
  }
  async del(id: string): Promise<void> {
    await this.pool.query(`DELETE FROM prov_withdrawal_locks WHERE id=$1`, [id]);
  }
  async all(): Promise<{ accountId: string; id: string; amount: bigint; untilMs: number }[]> {
    return (await this.pool.query(`SELECT id, account_id, amount, until_ms FROM prov_withdrawal_locks`)).rows.map(
      (r) => ({
        id: r.id as string,
        accountId: r.account_id as string,
        amount: BigInt(r.amount as string),
        untilMs: Number(r.until_ms),
      }),
    );
  }
}
