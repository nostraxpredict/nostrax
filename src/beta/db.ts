// Storage of the beta (D-092). Users are kept apart from chain data: a Testnet reset can wipe the chain part without losing anybody's registration.
import type { Pool } from 'pg';
import type { OracleProof } from '../oracle/oracleBattle.js';
import type { StoredDecision } from '../rounds/listedRunner.js';
import type { StoredEvent } from './events.js';
export const BETA_SCHEMA = `
CREATE TABLE IF NOT EXISTS beta_users (id bigserial PRIMARY KEY, auth_id text NOT NULL UNIQUE, username text NOT NULL, username_key text NOT NULL UNIQUE, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS beta_accounts (network text NOT NULL, user_id bigint NOT NULL REFERENCES beta_users(id), address text NOT NULL, trading_key text NOT NULL, funded boolean NOT NULL DEFAULT false, ready boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (network, user_id), UNIQUE (network, address), UNIQUE (network, trading_key));
CREATE TABLE IF NOT EXISTS beta_rounds (round_id text PRIMARY KEY, start_s bigint NOT NULL, end_s bigint NOT NULL, status text NOT NULL DEFAULT 'OPEN', payout_yes integer, proof jsonb, resolved_at timestamptz, paid_at timestamptz, result_tx text);
ALTER TABLE beta_rounds ADD COLUMN IF NOT EXISTS chart jsonb;
ALTER TABLE beta_rounds ADD COLUMN IF NOT EXISTS chart_final boolean NOT NULL DEFAULT false;
ALTER TABLE beta_users ADD COLUMN IF NOT EXISTS renamed_at timestamptz;
CREATE TABLE IF NOT EXISTS beta_events (id text PRIMARY KEY, key text NOT NULL UNIQUE, grp text NOT NULL, spec jsonb NOT NULL, rules jsonb NOT NULL, listed_s bigint NOT NULL);
CREATE INDEX IF NOT EXISTS beta_rounds_start ON beta_rounds (start_s DESC);
CREATE TABLE IF NOT EXISTS beta_fills (fill_id text NOT NULL, address text NOT NULL, round_id text NOT NULL, taker boolean NOT NULL, kind text NOT NULL, qty numeric NOT NULL, price integer NOT NULL, cash numeric NOT NULL, sh0 numeric NOT NULL, sh1 numeric NOT NULL, fee numeric NOT NULL, state text NOT NULL DEFAULT 'PENDING', tx text, matched_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (fill_id, address));
CREATE INDEX IF NOT EXISTS beta_fills_round ON beta_fills (round_id); CREATE INDEX IF NOT EXISTS beta_fills_addr ON beta_fills (address, matched_at DESC);
CREATE TABLE IF NOT EXISTS beta_results (round_id text NOT NULL, address text NOT NULL, start_s bigint NOT NULL, traded numeric NOT NULL, payout numeric NOT NULL, fee numeric NOT NULL, pnl numeric NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (round_id, address));
CREATE INDEX IF NOT EXISTS beta_results_start ON beta_results (start_s);
CREATE OR REPLACE FUNCTION beta_proof_final() RETURNS trigger AS $$ BEGIN IF OLD.proof IS NOT NULL AND NEW.proof IS DISTINCT FROM OLD.proof THEN RAISE EXCEPTION 'the proof of a round is final'; END IF; IF OLD.payout_yes IS NOT NULL AND NEW.payout_yes IS DISTINCT FROM OLD.payout_yes THEN RAISE EXCEPTION 'the result of a round is final'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS beta_proof_final ON beta_rounds; CREATE TRIGGER beta_proof_final BEFORE UPDATE ON beta_rounds FOR EACH ROW EXECUTE FUNCTION beta_proof_final();`;
export interface Bought {
  shares: bigint;
  avg: number | null;
  held: number | null;
}
export interface FillRow {
  fillId: string;
  address: string;
  roundId: string;
  taker: boolean;
  kind: string;
  qty: bigint;
  price: number;
  cash: bigint;
  sh0: bigint;
  sh1: bigint;
  fee: bigint;
}
export interface BetaUser {
  id: number;
  authId: string;
  username: string;
}
export interface BetaAccount {
  userId: number;
  username: string;
  address: string;
  tradingKey: string;
  funded: boolean;
  ready: boolean;
}
export type Period = 'day' | 'week' | 'all';
/** Names that would impersonate the platform. */
const RESERVED = /^(admin|administrator|nostrax|official|support|moderator|mod|system|stellar|binance|bot)$/;
export function usernameProblem(u: unknown): string | null {
  if (typeof u !== 'string' || !/^[A-Za-z0-9_]{3,20}$/.test(u)) return 'use 3 to 20 letters, numbers or _';
  if (RESERVED.test(u.toLowerCase().replace(/_/g, '')) || /nostrax/i.test(u.replace(/_/g, '')))
    return 'this name is reserved';
  return null;
}
export class BetaDb {
  constructor(
    readonly pool: Pool,
    readonly network = 'testnet',
  ) {}
  async migrate(): Promise<void> {
    await this.pool.query(BETA_SCHEMA);
  }
  // ---- users
  async user(authId: string): Promise<BetaUser | null> {
    const r = (await this.pool.query('SELECT id, auth_id, username FROM beta_users WHERE auth_id=$1', [authId]))
      .rows[0];
    return r ? { id: Number(r.id), authId: r.auth_id, username: r.username } : null;
  }
  /** Returns null when the name is taken. A user registers once and may rename later. */
  async createUser(authId: string, username: string): Promise<BetaUser | null> {
    const r = await this.pool.query(
      'INSERT INTO beta_users (auth_id, username, username_key) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id',
      [authId, username, username.toLowerCase()],
    );
    if (r.rowCount) return { id: Number(r.rows[0].id), authId, username };
    const u = await this.user(authId);
    return u && u.username === username ? u : null;
  }
  /** Once per 24 hours, so that names on the leaderboard stay recognisable. Results and money belong to the account, not to the name. */
  async renameUser(authId: string, username: string): Promise<'OK' | 'TAKEN' | 'WAIT'> {
    try {
      const r = await this.pool.query(
        `UPDATE beta_users SET username=$2, username_key=$3, renamed_at=now() WHERE auth_id=$1 AND (renamed_at IS NULL OR renamed_at < now() - interval '24 hours')`,
        [authId, username, username.toLowerCase()],
      );
      return r.rowCount ? 'OK' : 'WAIT';
    } catch (e) {
      if ((e as { code?: string }).code === '23505') return 'TAKEN';
      throw e;
    }
  }
  async nameFree(username: string): Promise<boolean> {
    return !(await this.pool.query('SELECT 1 FROM beta_users WHERE username_key=$1', [username.toLowerCase()]))
      .rowCount;
  }
  private acc = (r: any): BetaAccount => ({
    userId: Number(r.user_id),
    username: r.username,
    address: r.address,
    tradingKey: r.trading_key,
    funded: r.funded,
    ready: r.ready,
  });
  async account(userId: number): Promise<BetaAccount | null> {
    const r = (
      await this.pool.query(
        'SELECT a.*, u.username FROM beta_accounts a JOIN beta_users u ON u.id=a.user_id WHERE network=$1 AND user_id=$2',
        [this.network, userId],
      )
    ).rows[0];
    return r ? this.acc(r) : null;
  }
  async readyAccounts(): Promise<BetaAccount[]> {
    return (
      await this.pool.query(
        'SELECT a.*, u.username FROM beta_accounts a JOIN beta_users u ON u.id=a.user_id WHERE network=$1 AND ready',
        [this.network],
      )
    ).rows.map(this.acc);
  }
  /** Binds the wallet and trading key of a user. Until the account has been funded both may still be replaced (an interrupted sign-up); afterwards they are fixed. Null = refused or already used by somebody else. */
  async bindAccount(userId: number, address: string, tradingKey: string): Promise<BetaAccount | null> {
    try {
      await this.pool.query(
        'INSERT INTO beta_accounts (network, user_id, address, trading_key) VALUES ($1,$2,$3,$4) ON CONFLICT (network, user_id) DO UPDATE SET address=EXCLUDED.address, trading_key=EXCLUDED.trading_key WHERE NOT beta_accounts.funded',
        [this.network, userId, address, tradingKey],
      );
    } catch (e) {
      if ((e as { code?: string }).code === '23505') return null;
      throw e;
    }
    const a = await this.account(userId);
    return a && a.address === address && a.tradingKey === tradingKey ? a : null;
  }
  async setFunded(userId: number): Promise<void> {
    await this.pool.query('UPDATE beta_accounts SET funded=true WHERE network=$1 AND user_id=$2', [
      this.network,
      userId,
    ]);
  }
  /** the gift certainly did not arrive (the transaction failed) */
  async clearFunded(userId: number): Promise<void> {
    await this.pool.query('UPDATE beta_accounts SET funded=false WHERE network=$1 AND user_id=$2 AND NOT ready', [
      this.network,
      userId,
    ]);
  }
  async readyWithoutTrades(): Promise<BetaAccount[]> {
    return (
      await this.pool.query(
        'SELECT a.*, u.username FROM beta_accounts a JOIN beta_users u ON u.id=a.user_id WHERE network=$1 AND ready AND NOT EXISTS (SELECT 1 FROM beta_fills f WHERE f.address=a.address)',
        [this.network],
      )
    ).rows.map(this.acc);
  }
  async reopen(userId: number): Promise<void> {
    await this.pool.query('UPDATE beta_accounts SET ready=false, funded=false WHERE network=$1 AND user_id=$2', [
      this.network,
      userId,
    ]);
  }
  async setReady(userId: number): Promise<void> {
    await this.pool.query('UPDATE beta_accounts SET ready=true, funded=true WHERE network=$1 AND user_id=$2', [
      this.network,
      userId,
    ]);
  }
  async fundedSince(hours: number): Promise<number> {
    return Number(
      (
        await this.pool.query(
          `SELECT count(*) n FROM beta_accounts WHERE network=$1 AND funded AND created_at > now() - make_interval(hours => $2)`,
          [this.network, hours],
        )
      ).rows[0].n,
    );
  }
  // ---- rounds
  /** several at once: at a start there are about a hundred, and one after the other took 20 seconds */
  async openRounds(l: readonly { id: string; startS: number; endS: number }[]): Promise<void> {
    if (!l.length) return;
    await this.pool.query(
      'INSERT INTO beta_rounds (round_id, start_s, end_s) SELECT * FROM unnest($1::text[], $2::bigint[], $3::bigint[]) ON CONFLICT DO NOTHING',
      [l.map((r) => r.id), l.map((r) => r.startS), l.map((r) => r.endS)],
    );
  }
  async openRound(id: string, startS: number, endS: number): Promise<void> {
    await this.pool.query(
      'INSERT INTO beta_rounds (round_id, start_s, end_s) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
      [id, startS, endS],
    );
  }
  async loadProof(id: string): Promise<OracleProof | null> {
    return (await this.pool.query('SELECT proof FROM beta_rounds WHERE round_id=$1', [id])).rows[0]?.proof ?? null;
  }
  async saveProof(id: string, p: OracleProof, payoutYes: number | null): Promise<void> {
    await this.pool.query(
      `INSERT INTO beta_rounds (round_id, start_s, end_s, proof, payout_yes, status) VALUES ($1,$2,$3,$4,$5,'PROVEN') ON CONFLICT (round_id) DO UPDATE SET proof=EXCLUDED.proof, payout_yes=EXCLUDED.payout_yes, status=CASE WHEN beta_rounds.status='OPEN' THEN 'PROVEN' ELSE beta_rounds.status END`,
      [id, p.input.startS, p.input.endS, JSON.stringify(p), payoutYes],
    );
  }
  /** `final` = rebuilt after the end from the official prices; a live chart never replaces a final one */
  async saveChart(id: string, c: unknown[], final = false): Promise<void> {
    await this.pool.query(
      'UPDATE beta_rounds SET chart=$2, chart_final=$3 WHERE round_id=$1 AND ($3 OR NOT chart_final)',
      [id, JSON.stringify(c), final],
    );
  }
  async chartFinal(id: string): Promise<boolean> {
    return (
      (await this.pool.query('SELECT chart_final FROM beta_rounds WHERE round_id=$1', [id])).rows[0]?.chart_final ??
      false
    );
  }
  /** Prices of the first side at which a round really traded, oldest first. In a plain trade of shares of the second side the price is that of the second side. */
  async oddsTrades(id: string): Promise<{ t: number; price: number }[]> {
    return (
      await this.pool.query(
        `SELECT extract(epoch FROM matched_at)::float8 t, CASE WHEN kind='TRADE' AND sh0=0 THEN 1000000-price ELSE price END p FROM beta_fills WHERE round_id=$1 AND taker AND state<>'FAILED' ORDER BY matched_at, fill_id`,
        [id],
      )
    ).rows.map((r) => ({ t: Number(r.t), price: Number(r.p) / 1e6 }));
  }
  // ---- sports and politics
  /** everything that is still running or was ever traded */
  async loadEvents(nowS: number): Promise<StoredEvent[]> {
    return (
      await this.pool.query(
        `SELECT * FROM beta_events e WHERE (rules->>'cutoff')::bigint > $1::bigint - 172800 OR EXISTS (SELECT 1 FROM beta_fills f WHERE f.round_id=e.id) ORDER BY listed_s`,
        [nowS],
      )
    ).rows.map((r) => ({
      id: r.id,
      key: r.key,
      grp: r.grp,
      spec: r.spec,
      rules: r.rules,
      listedS: Number(r.listed_s),
    }));
  }
  async addEvent(e: StoredEvent): Promise<void> {
    await this.pool.query(
      'INSERT INTO beta_events (id, key, grp, spec, rules, listed_s) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING',
      [e.id, e.key, e.grp, JSON.stringify(e.spec), JSON.stringify(e.rules), e.listedS],
    );
  }
  /** forgets a market that was never traded */
  async removeEvent(id: string): Promise<boolean> {
    const n = (
      await this.pool.query(
        'DELETE FROM beta_events e WHERE id=$1 AND NOT EXISTS (SELECT 1 FROM beta_fills f WHERE f.round_id=e.id)',
        [id],
      )
    ).rowCount;
    if (n)
      await this.pool.query(
        'DELETE FROM beta_rounds r WHERE round_id=$1 AND NOT EXISTS (SELECT 1 FROM beta_fills f WHERE f.round_id=r.round_id)',
        [id],
      );
    return !!n;
  }
  /** the first decision is final (the trigger refuses another one) */
  async saveDecision(id: string, d: StoredDecision): Promise<void> {
    const n = (
      await this.pool.query(
        `UPDATE beta_rounds SET proof=$2, payout_yes=$3, status=CASE WHEN status='OPEN' THEN 'PROVEN' ELSE status END WHERE round_id=$1`,
        [
          id,
          JSON.stringify({
            kind: 'EVENT',
            source: d.evidence.second
              ? 'Predict.fun + Polymarket + Polygon'
              : d.evidence.independent.type === 'CHAIN_PAYOUT'
                ? 'Polymarket + Polygon'
                : 'Predict.fun',
            ...d,
          }),
          d.payoutYes,
        ],
      )
    ).rowCount;
    if (n !== 1) throw new Error('the market is not in our records');
  }
  async loadDecision(id: string): Promise<StoredDecision | null> {
    const p = (await this.pool.query('SELECT proof FROM beta_rounds WHERE round_id=$1', [id])).rows[0]?.proof;
    return p ? { payoutYes: p.payoutYes, evidence: p.evidence } : null;
  }
  async paidOf(ids: string[]): Promise<Set<string>> {
    return new Set(
      (
        await this.pool.query(`SELECT round_id FROM beta_rounds WHERE status='PAID' AND round_id=ANY($1)`, [ids])
      ).rows.map((r) => r.round_id as string),
    );
  }
  async times(id: string): Promise<{ startS: number; endS: number } | null> {
    const r = (await this.pool.query('SELECT start_s, end_s FROM beta_rounds WHERE round_id=$1', [id])).rows[0];
    return r ? { startS: Number(r.start_s), endS: Number(r.end_s) } : null;
  }
  async chart(id: string): Promise<unknown[]> {
    return ((await this.pool.query('SELECT chart FROM beta_rounds WHERE round_id=$1', [id])).rows[0]?.chart ?? []).map(
      (p: Record<string, unknown>) =>
        'BTC' in p
          ? /* stored by the first version */ { t: p['t'], YES: p['BTC'], NO: p['SOL'], chance: p['chance'] }
          : p,
    );
  }
  async markResolved(id: string, tx: string | null = null): Promise<void> {
    await this.pool.query(
      `UPDATE beta_rounds SET status=CASE WHEN status IN ('OPEN','PROVEN') THEN 'RESOLVED' ELSE status END, resolved_at=coalesce(resolved_at, now()), result_tx=coalesce(result_tx,$2) WHERE round_id=$1`,
      [id, tx],
    );
  }
  /** Books the result of every participant, once. Only confirmed trades count. */
  async markPaid(id: string): Promise<void> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const r = (await c.query('SELECT start_s, payout_yes FROM beta_rounds WHERE round_id=$1 FOR UPDATE', [id]))
        .rows[0];
      if (!r || r.payout_yes === null) throw new Error('round has no result');
      await c.query(
        `INSERT INTO beta_results (round_id, address, start_s, traded, payout, fee, pnl) SELECT $1, address, $2, sum(abs(cash)), floor((sum(sh0)*$3::int + sum(sh1)*(1000000-$3::int))/1000000), sum(fee), sum(cash) + floor((sum(sh0)*$3::int + sum(sh1)*(1000000-$3::int))/1000000) FROM beta_fills WHERE round_id=$1 AND state='SETTLED' GROUP BY address ON CONFLICT DO NOTHING`,
        [id, r.start_s, r.payout_yes],
      );
      await c.query(`UPDATE beta_rounds SET status='PAID', paid_at=coalesce(paid_at, now()) WHERE round_id=$1`, [id]);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }
  /** finished rounds of one series (its number is part of the round id) */
  async rounds(series: number, limit: number): Promise<any[]> {
    return (
      await this.pool.query(
        `SELECT r.round_id, r.start_s, r.end_s, r.status, r.payout_yes, r.proof->'returnPpm' AS returns, r.proof->'verdict' AS verdict, r.proof->>'hash' AS proof_hash, r.result_tx, coalesce((SELECT sum(abs(cash)) FROM beta_fills f WHERE f.round_id=r.round_id AND f.taker AND f.state<>'FAILED'),0) AS volume FROM beta_rounds r WHERE r.proof IS NOT NULL AND substr(r.round_id, 25, 8)=$2 ORDER BY start_s DESC LIMIT $1`,
        [limit, series.toString(16).padStart(8, '0')],
      )
    ).rows;
  }
  /** result and volume of many markets with one question to the database */
  async eventInfo(
    ids: string[],
  ): Promise<Map<string, { status: string | null; payoutYes: number | null; volume: string }>> {
    const q = await this.pool.query(
      `SELECT i.id, r.status, r.payout_yes, (SELECT coalesce(sum(abs(f.cash)),0) FROM beta_fills f WHERE f.round_id=i.id AND f.taker AND f.state<>'FAILED') v FROM unnest($1::text[]) i(id) LEFT JOIN beta_rounds r ON r.round_id=i.id`,
      [ids],
    );
    return new Map(
      q.rows.map((x) => [x.id as string, { status: x.status, payoutYes: x.payout_yes, volume: String(x.v) }]),
    );
  }
  async volume(id: string): Promise<string> {
    return String(
      (
        await this.pool.query(
          `SELECT coalesce(sum(abs(cash)),0) v FROM beta_fills WHERE round_id=$1 AND taker AND state<>'FAILED'`,
          [id],
        )
      ).rows[0].v,
    );
  }
  /** Rounds that still may hold trades in our own records (for the restart). */
  async unfinished(): Promise<{ id: string; startS: number; endS: number }[]> {
    return (
      await this.pool.query(
        `SELECT round_id, start_s, end_s FROM beta_rounds r WHERE status<>'PAID' AND EXISTS (SELECT 1 FROM beta_fills f WHERE f.round_id=r.round_id) ORDER BY start_s`,
      )
    ).rows.map((r) => ({ id: r.round_id, startS: Number(r.start_s), endS: Number(r.end_s) }));
  }
  async holders(id: string): Promise<string[]> {
    return (await this.pool.query('SELECT DISTINCT address FROM beta_fills WHERE round_id=$1', [id])).rows.map(
      (r) => r.address,
    );
  }
  // ---- trades
  async addFills(rows: FillRow[]): Promise<void> {
    for (const f of rows)
      await this.pool.query(
        'INSERT INTO beta_fills (fill_id,address,round_id,taker,kind,qty,price,cash,sh0,sh1,fee) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING',
        [
          f.fillId,
          f.address,
          f.roundId,
          f.taker,
          f.kind,
          f.qty.toString(),
          f.price,
          f.cash.toString(),
          f.sh0.toString(),
          f.sh1.toString(),
          f.fee.toString(),
        ],
      );
  }
  async setFillState(fillId: string, state: 'SETTLED' | 'FAILED', tx: string | null): Promise<void> {
    await this.pool.query(`UPDATE beta_fills SET state=$2, tx=coalesce($3, tx) WHERE fill_id=$1 AND state<>'SETTLED'`, [
      fillId,
      state,
      tx,
    ]);
  }
  /** After a restart: take over the final state from the settlement table (a crash can fall between the two writes). */
  async repairFillStates(): Promise<number> {
    return (
      (
        await this.pool.query(
          `UPDATE beta_fills b SET state=c.state, tx=coalesce(b.tx, c.tx_hash) FROM clob_fills c WHERE c.fill_id=b.fill_id AND b.state='PENDING' AND c.state IN ('SETTLED','FAILED')`,
        )
      ).rowCount ?? 0
    );
  }
  /** settled trades of the last six days whose transaction we do not know (src/beta/links.ts) */
  async missingLinks(): Promise<{ fillId: string; roundId: string; matchedMs: number }[]> {
    return (
      await this.pool.query(
        `SELECT DISTINCT ON (fill_id) fill_id, round_id, matched_at FROM beta_fills WHERE state='SETTLED' AND tx IS NULL AND matched_at > now() - interval '6 days' ORDER BY fill_id LIMIT 500`,
      )
    ).rows.map((x) => ({ fillId: x.fill_id, roundId: x.round_id, matchedMs: new Date(x.matched_at).getTime() }));
  }
  async setLink(fillId: string, tx: string): Promise<void> {
    await this.pool.query(`UPDATE beta_fills SET tx=$2 WHERE fill_id=$1 AND state='SETTLED' AND tx IS NULL`, [
      fillId,
      tx,
    ]);
  }
  /** a market and all its trades, for the public record */
  async recordOf(id: string): Promise<{
    startS: number;
    endS: number;
    fills: { fillId: string; state: string; tx: string | null; qty: string; price: number }[];
  } | null> {
    const r = (await this.pool.query('SELECT start_s, end_s FROM beta_rounds WHERE round_id=$1', [id])).rows[0];
    if (!r) return null;
    const f = (
      await this.pool.query(
        'SELECT DISTINCT ON (fill_id) fill_id, state, tx, qty, price FROM beta_fills WHERE round_id=$1 ORDER BY fill_id, taker DESC',
        [id],
      )
    ).rows;
    return {
      startS: Number(r.start_s),
      endS: Number(r.end_s),
      fills: f.map((x) => ({
        fillId: x.fill_id,
        state: x.state,
        tx: x.tx,
        qty: String(x.qty),
        price: Number(x.price),
      })),
    };
  }
  async trades(address: string, limit: number): Promise<any[]> {
    return (
      await this.pool.query(
        `SELECT f.fill_id, f.round_id, r.start_s, f.taker, f.kind, f.qty, f.price, f.cash, f.sh0, f.sh1, f.fee, f.state, f.tx, f.matched_at, r.payout_yes, r.status AS round_status FROM beta_fills f JOIN beta_rounds r USING (round_id) WHERE f.address=$1 ORDER BY f.matched_at DESC LIMIT $2`,
        [address, limit],
      )
    ).rows;
  }
  async results(address: string, limit: number): Promise<any[]> {
    return (
      await this.pool.query(
        `SELECT x.round_id, x.start_s, x.traded, x.payout, x.fee, x.pnl, r.payout_yes FROM beta_results x JOIN beta_rounds r USING (round_id) WHERE x.address=$1 ORDER BY x.start_s DESC LIMIT $2`,
        [address, limit],
      )
    ).rows;
  }
  /** What an account bought, per round and side (0 = first, 1 = second), prices without the fee. `avg` = over everything bought; `held` = cost of the shares still held (a sale takes shares out at their average cost, so buying again after selling everything starts fresh). */
  async bought(address: string, rounds: string[]): Promise<Map<string, [Bought, Bought]>> {
    const out = new Map<string, [Bought, Bought]>();
    if (!rounds.length) return out;
    const run = new Map<string, { sh: number; cost: number; all: number; paid: number }>();
    for (const r of (
      await this.pool.query(
        `SELECT round_id, cash, fee, sh0, sh1 FROM beta_fills WHERE address=$1 AND state<>'FAILED' AND round_id=ANY($2) ORDER BY matched_at, fill_id`,
        [address, rounds],
      )
    ).rows) {
      const m = out.get(r.round_id) ?? [
        { shares: 0n, avg: null, held: null },
        { shares: 0n, avg: null, held: null },
      ];
      out.set(r.round_id, m as [Bought, Bought]);
      for (const o of [0, 1] as const) {
        const q = BigInt(o ? r.sh1 : r.sh0);
        if (q === 0n) continue;
        const k = `${r.round_id}${o}`,
          x = run.get(k) ?? { sh: 0, cost: 0, all: 0, paid: 0 };
        run.set(k, x);
        const n = Number(q);
        if (n > 0) {
          const c = -Number(r.cash) - Number(r.fee);
          x.sh += n;
          x.cost += c;
          x.all += n;
          x.paid += c;
          m[o]!.shares += q;
        } else {
          x.cost -= x.sh > 0 ? (x.cost * Math.min(-n, x.sh)) / x.sh : 0;
          x.sh = Math.max(0, x.sh + n);
          if (x.sh === 0) x.cost = 0;
        }
        m[o]!.avg = x.all ? x.paid / x.all : null;
        m[o]!.held = x.sh ? x.cost / x.sh : null;
      }
    }
    return out;
  }
  /** Totals of one account. Profit counts finished rounds only; volume and rounds count every trade that did not fail. */
  async totals(
    userId: number,
    address: string,
  ): Promise<{ joinedAt: number; pnl: string; best: string; rounds: number; traded: string }> {
    const [u, r, f] = await Promise.all([
      this.pool.query('SELECT created_at FROM beta_users WHERE id=$1', [userId]),
      this.pool.query('SELECT coalesce(sum(pnl),0) pnl, coalesce(max(pnl),0) best FROM beta_results WHERE address=$1', [
        address,
      ]),
      this.pool.query(
        `SELECT count(DISTINCT round_id)::int n, coalesce(sum(abs(cash)),0) v FROM beta_fills WHERE address=$1 AND state<>'FAILED'`,
        [address],
      ),
    ]);
    return {
      joinedAt: +u.rows[0].created_at,
      pnl: String(r.rows[0].pnl),
      best: String(r.rows[0].best),
      rounds: f.rows[0].n,
      traded: String(f.rows[0].v),
    };
  }
  /** Running profit since a moment, one point per finished round (at its end), thinned out to at most `max` points; the last point is always there. */
  async profitLine(address: string, sinceS: number, max = 300): Promise<{ t: number; pnl: string }[]> {
    return (
      await this.pool.query(
        `WITH x AS (SELECT r.end_s t, sum(x.pnl) OVER (ORDER BY x.start_s) pnl, row_number() OVER (ORDER BY x.start_s DESC) k, count(*) OVER () n FROM beta_results x JOIN beta_rounds r USING (round_id) WHERE x.address=$1 AND r.end_s>=$2) SELECT t, pnl FROM x WHERE (k-1) % greatest(1, ceil(n::numeric/$3)::int) = 0 ORDER BY t`,
        [address, Math.floor(sinceS), max],
      )
    ).rows.map((r) => ({ t: Number(r.t), pnl: String(r.pnl) }));
  }
  /** Profit of finished rounds. Only real registered users appear (not the platform's bot, not our own automatic test users); below `minRounds` nobody is ranked. */
  async leaderboard(
    period: Period,
    nowS: number,
    minRounds: number,
    limit = 100,
  ): Promise<{ rank: number; username: string; pnl: string; rounds: number; wins: number; traded: string }[]> {
    const from =
      period === 'all'
        ? 0
        : period === 'day'
          ? Math.floor(nowS / 86_400) * 86_400
          : (Math.floor((nowS / 86_400 + 3) / 7) * 7 - 3) * 86_400; // UTC day; week starts on Monday 00:00 UTC
    return (
      await this.pool.query(
        `SELECT u.username, sum(x.pnl) pnl, count(*)::int rounds, count(*) FILTER (WHERE x.pnl>0)::int wins, sum(x.traded) traded FROM beta_results x JOIN beta_accounts a ON a.address=x.address AND a.network=$1 JOIN beta_users u ON u.id=a.user_id WHERE u.auth_id NOT LIKE 'test:%' AND x.start_s>=$2 GROUP BY u.username HAVING count(*)>=$3 ORDER BY sum(x.pnl) DESC, count(*) DESC, u.username LIMIT $4`,
        [this.network, from, minRounds, limit],
      )
    ).rows.map((r, i) => ({
      rank: i + 1,
      username: r.username,
      pnl: String(r.pnl),
      rounds: r.rounds,
      wins: r.wins,
      traded: String(r.traded),
    }));
  }
  async scorecard(
    addresses: string[],
    sinceS: number,
  ): Promise<{
    rounds: number;
    pnl: string;
    traded: string;
    worstRound: string;
    bestRound: string;
    platformFees: string;
  }> {
    const r = (
        await this.pool.query(
          `SELECT count(*)::int n, coalesce(sum(pnl),0) pnl, coalesce(sum(traded),0) traded, coalesce(min(pnl),0) worst, coalesce(max(pnl),0) best FROM beta_results WHERE address=ANY($1) AND start_s>=$2`,
          [addresses, sinceS],
        )
      ).rows[0],
      f = (await this.pool.query('SELECT coalesce(sum(fee),0) f FROM beta_results WHERE start_s>=$1', [sinceS]))
        .rows[0];
    return {
      rounds: r.n,
      pnl: String(r.pnl),
      traded: String(r.traded),
      worstRound: String(r.worst),
      bestRound: String(r.best),
      platformFees: String(f.f),
    };
  }
}
