import { log } from '../redact.js';
import pg from 'pg';
import { SCHEMA_SQL } from './schema.js';
import { MarketSpec, marketId, metadataHash, validatePayoutVector, type RejectedMarket } from '../market/model.js';
import { assertTransition, type MarketStatus } from '../market/lifecycle.js';
import { hashCanonical } from '../canonical.js';

export type UpsertResult =
  | { kind: 'CREATED'; id: string; hash: string }
  | { kind: 'DUPLICATE'; id: string; hash: string }
  /** Same external identity (or condition) but different immutable content. The stored market is NEVER overwritten. */
  | { kind: 'CONFLICT'; id: string; storedHash: string; incomingHash: string };

export interface MarketRow {
  id: string;
  provider: string;
  provider_market_id: string;
  category: string;
  market_type: string;
  spec: MarketSpec;
  metadata_hash: string;
  status: MarketStatus;
  payout_vector: number[] | null;
  onchain: Record<string, unknown> | null;
}

export class RegistryStore {
  constructor(readonly pool: pg.Pool) {}
  /** An idle connection that dies (database restart) makes the pool emit 'error'; without a listener that would crash the whole process. The next query opens a new connection or fails visibly at its caller. */
  static connect(url: string): RegistryStore {
    const pool = new pg.Pool({ connectionString: url, max: 5 });
    pool.on('error', (e) => log('error', 'database connection lost', String(e.message)));
    return new RegistryStore(pool);
  }
  async close(): Promise<void> {
    await this.pool.end();
  }
  async migrate(): Promise<void> {
    await this.pool.query(SCHEMA_SQL);
  }

  /** Validates, derives id and hash, and inserts exactly once. Safe to call repeatedly and concurrently. */
  async upsertSpec(input: unknown, initial: MarketStatus = 'VALIDATED'): Promise<UpsertResult> {
    const spec = MarketSpec.parse(input);
    const id = marketId(spec),
      hash = metadataHash(spec);
    const cond = (spec.details['providerRefs'] as { conditionId?: string } | undefined)?.conditionId ?? null;
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const ins = await c.query(
        `INSERT INTO markets (id, provider, provider_market_id, condition_id, category, market_type, spec, metadata_hash, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id`,
        [
          id,
          spec.provider,
          spec.providerMarketId,
          cond,
          spec.category,
          spec.marketType,
          JSON.stringify(spec),
          hash,
          initial,
        ],
      );
      if (ins.rowCount === 1) {
        await c.query(`INSERT INTO market_events (market_id, kind, data) VALUES ($1,'CREATED',$2)`, [
          id,
          { hash, status: initial },
        ]);
        await c.query('COMMIT');
        return { kind: 'CREATED', id, hash };
      }
      // Existing identity: either by (provider, providerMarketId) or by condition id.
      const ex = await c.query(
        `SELECT id, metadata_hash FROM markets WHERE (provider = $1 AND provider_market_id = $2) OR (provider = $1 AND condition_id = $3)`,
        [spec.provider, spec.providerMarketId, cond],
      );
      const row = ex.rows[0] as { id: string; metadata_hash: string } | undefined;
      if (!row) throw new Error('upsert conflict without a matching row');
      if (row.metadata_hash === hash && row.id === id) {
        await c.query('COMMIT');
        return { kind: 'DUPLICATE', id, hash };
      }
      await c.query(`INSERT INTO market_events (market_id, kind, data) VALUES ($1,'CONFLICT',$2)`, [
        row.id,
        { storedHash: row.metadata_hash, incomingHash: hash, incomingId: id },
      ]);
      await c.query('COMMIT');
      return { kind: 'CONFLICT', id: row.id, storedHash: row.metadata_hash, incomingHash: hash };
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  async get(id: string): Promise<MarketRow | null> {
    const r = await this.pool.query('SELECT * FROM markets WHERE id = $1', [id]);
    return (r.rows[0] as MarketRow | undefined) ?? null;
  }

  async list(f: { status?: MarketStatus; marketType?: string } = {}): Promise<MarketRow[]> {
    const r = await this.pool.query(
      `SELECT * FROM markets WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR market_type = $2) ORDER BY created_at, id`,
      [f.status ?? null, f.marketType ?? null],
    );
    return r.rows as MarketRow[];
  }

  /** Application-level transition (also enforced by the DB trigger). Optimistic on the expected current status. */
  async transition(id: string, to: MarketStatus, reason: string, payout?: number[]): Promise<void> {
    const cur = await this.get(id);
    if (!cur) throw new Error(`unknown market ${id}`);
    assertTransition(cur.status, to);
    if (payout) {
      if (to !== 'RESOLVED' && to !== 'VOID') throw new Error('payout vector only on RESOLVED/VOID');
      const err = validatePayoutVector(cur.spec.outcomes.length, payout);
      if (err) throw new Error(err);
    } else if (to === 'RESOLVED') throw new Error('RESOLVED requires a payout vector');
    const r = await this.pool.query(
      `UPDATE markets SET status = $2, payout_vector = COALESCE($3, payout_vector) WHERE id = $1 AND status = $4`,
      [id, to, payout ?? null, cur.status],
    );
    if (r.rowCount !== 1) throw new Error(`concurrent change on ${id}`);
    await this.pool.query(`INSERT INTO market_events (market_id, kind, data) VALUES ($1,'TRANSITION',$2)`, [
      id,
      { from: cur.status, to, reason, payout: payout ?? null },
    ]);
  }

  async setOnchain(id: string, onchain: Record<string, unknown>): Promise<void> {
    await this.pool.query(`UPDATE markets SET onchain = $2 WHERE id = $1`, [id, onchain]);
    await this.pool.query(`INSERT INTO market_events (market_id, kind, data) VALUES ($1,'ONCHAIN',$2)`, [id, onchain]);
  }

  async recordRejection(r: RejectedMarket): Promise<void> {
    await this.pool.query(
      `INSERT INTO rejections (provider_market_id, category_slug, reason) VALUES ($1,$2,$3)
       ON CONFLICT (provider_market_id, reason) DO UPDATE SET count = rejections.count + 1, last_seen = now()`,
      [r.providerMarketId, r.providerCategorySlug, r.reason.slice(0, 500)],
    );
  }

  async snapshot(categoryId: number, slug: string, payload: unknown): Promise<void> {
    await this.pool.query(
      `INSERT INTO provider_snapshots (category_id, slug, payload, payload_hash) VALUES ($1,$2,$3,$4)
       ON CONFLICT (category_id) DO UPDATE SET payload = EXCLUDED.payload, payload_hash = EXCLUDED.payload_hash, fetched_at = now()`,
      [categoryId, slug, JSON.stringify(payload), hashCanonical(payload)],
    );
  }

  // ---- crash-recoverable sync runs ----
  /** Marks stale RUNNING runs (heartbeat older than staleMs) ABANDONED and returns the cursor of the most recent one to resume from. */
  async recoverRuns(job: string, staleMs: number): Promise<{ resumeCursor: string | null; abandoned: number }> {
    const r = await this.pool.query(
      `UPDATE sync_runs SET status = 'ABANDONED', finished_at = now()
       WHERE job = $1 AND status = 'RUNNING' AND heartbeat < now() - ($2::int * interval '1 millisecond') RETURNING cursor, id`,
      [job, staleMs],
    );
    const last = r.rows.sort((a, b) => Number(b.id) - Number(a.id))[0] as { cursor: string | null } | undefined;
    return { resumeCursor: last?.cursor ?? null, abandoned: r.rowCount ?? 0 };
  }
  async startRun(job: string, cursor: string | null): Promise<number> {
    const r = await this.pool.query(
      `INSERT INTO sync_runs (job, status, cursor) VALUES ($1,'RUNNING',$2) RETURNING id`,
      [job, cursor],
    );
    return Number(r.rows[0].id);
  }
  async heartbeat(runId: number, cursor: string | null): Promise<void> {
    await this.pool.query(`UPDATE sync_runs SET heartbeat = now(), cursor = $2 WHERE id = $1`, [runId, cursor]);
  }
  async finishRun(runId: number, status: 'COMPLETED' | 'FAILED', stats: unknown, error?: string): Promise<void> {
    await this.pool.query(
      `UPDATE sync_runs SET status = $2, finished_at = now(), stats = $3, error = $4 WHERE id = $1`,
      [runId, status, JSON.stringify(stats), error ?? null],
    );
  }
}
