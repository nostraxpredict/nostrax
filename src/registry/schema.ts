/** Registry schema. Immutability and lifecycle rules are enforced by the database, not only by application code. */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS markets (
  id                 text PRIMARY KEY,
  provider           text NOT NULL,
  provider_market_id text NOT NULL,
  condition_id       text,
  category           text NOT NULL,
  market_type        text NOT NULL,
  spec               jsonb NOT NULL,
  metadata_hash      text NOT NULL CHECK (metadata_hash ~ '^[0-9a-f]{64}$'),
  status             text NOT NULL,
  payout_vector      integer[],
  onchain            jsonb,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_market_id),
  CHECK (payout_vector IS NULL OR status IN ('RESOLVED','VOID')),
  CHECK (status IN ('DRAFT','VALIDATED','OPEN','CLOSED','AWAITING_RESOLUTION','DISPUTED','RESOLVED','VOID','CANCELLED'))
);
CREATE UNIQUE INDEX IF NOT EXISTS markets_provider_condition ON markets (provider, condition_id) WHERE condition_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS markets_status ON markets (status);

CREATE TABLE IF NOT EXISTS market_events (
  id         bigserial PRIMARY KEY,
  market_id  text,
  kind       text NOT NULL,
  data       jsonb NOT NULL DEFAULT '{}',
  at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS rejections (
  provider_market_id text NOT NULL,
  category_slug      text NOT NULL,
  reason             text NOT NULL,
  count              integer NOT NULL DEFAULT 1,
  first_seen         timestamptz NOT NULL DEFAULT now(),
  last_seen          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_market_id, reason)
);

CREATE TABLE IF NOT EXISTS provider_snapshots (
  category_id  bigint PRIMARY KEY,
  slug         text NOT NULL,
  payload      jsonb NOT NULL,
  payload_hash text NOT NULL,
  fetched_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sync_runs (
  id          bigserial PRIMARY KEY,
  job         text NOT NULL,
  status      text NOT NULL CHECK (status IN ('RUNNING','COMPLETED','FAILED','ABANDONED')),
  cursor      text,
  heartbeat   timestamptz NOT NULL DEFAULT now(),
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  stats       jsonb NOT NULL DEFAULT '{}',
  error       text
);

-- Phase 2: per-market on-chain lifecycle (pm_market v2) with measurements; crash-recoverable stage machine.
CREATE TABLE IF NOT EXISTS lifecycles (
  market_id    text PRIMARY KEY REFERENCES markets(id),
  contract_id  text NOT NULL,
  onchain_id   text NOT NULL,
  stage        text NOT NULL CHECK (stage IN ('CREATING','FUNDING','TRADING','CLOSED','AWAITING','RESOLVING','RESOLVED','VOIDED','RECONCILED','QUARANTINED','FAILED')),
  t            jsonb NOT NULL DEFAULT '{}',
  m            jsonb NOT NULL DEFAULT '{}',
  txs          jsonb NOT NULL DEFAULT '{}',
  holdings     jsonb NOT NULL DEFAULT '{}',
  api_requests integer NOT NULL DEFAULT 0,
  note         text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS resolution_jobs (
  market_id     text PRIMARY KEY REFERENCES markets(id),
  state         text NOT NULL CHECK (state IN ('PENDING','SUBMITTING','CONFIRMED','QUARANTINED')),
  payout        integer[],
  evidence_hash text,
  decision      jsonb,
  attempts      integer NOT NULL DEFAULT 0,
  tx_hash       text,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS provider_reads (
  id            bigserial PRIMARY KEY,
  market_id     text NOT NULL,
  read_at       timestamptz NOT NULL DEFAULT now(),
  decision_kind text NOT NULL,
  evidence_hash text,
  detail        text
);

-- Phase 3: durable settlement queue for CLOB fills (idempotent: the on-chain fill_id is the idempotency key).
CREATE TABLE IF NOT EXISTS clob_fills (
  fill_id     text PRIMARY KEY,
  market_id   text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('TRADE','MINT','MERGE')),
  qty         text NOT NULL,
  price       text NOT NULL,
  a_hash      text NOT NULL,
  b_hash      text NOT NULL,
  payload     text NOT NULL,
  state       text NOT NULL CHECK (state IN ('PENDING','SUBMITTING','SETTLED','FAILED')),
  attempts    integer NOT NULL DEFAULT 0,
  tx_hash     text,
  error       text,
  submitted_at timestamptz,
  settled_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE clob_fills DROP CONSTRAINT IF EXISTS clob_fills_state_check;
ALTER TABLE clob_fills ADD CONSTRAINT clob_fills_state_check CHECK (state IN ('PENDING','SUBMITTING','MATCHED','PENDING_SETTLEMENT','UNKNOWN_OUTCOME','SETTLED','FAILED'));
ALTER TABLE clob_fills ADD COLUMN IF NOT EXISTS batch_id text;
ALTER TABLE clob_fills ADD COLUMN IF NOT EXISTS submitter text;
ALTER TABLE clob_fills ADD COLUMN IF NOT EXISTS enqueued_ms bigint;
ALTER TABLE clob_fills ADD COLUMN IF NOT EXISTS settled_ms bigint;

-- Phase 4.4: durable withdrawal locks (written BEFORE a withdrawal window is granted; a stale lock only lowers what can be withdrawn and expires)
CREATE TABLE IF NOT EXISTS prov_withdrawal_locks (
  id          text PRIMARY KEY,
  account_id  text NOT NULL,
  amount      text NOT NULL,
  until_ms    bigint NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Phase 4.2: durable record of wallet-order collateral reservations (reserve before admission, refund after cancel/expiry/fill). Chain is the authority; this table drives recovery.
CREATE TABLE IF NOT EXISTS clob_reservations (
  order_hash  text PRIMARY KEY,
  market_id   text NOT NULL,
  maker       text NOT NULL,
  side        integer NOT NULL,
  payload     text NOT NULL,
  state       text NOT NULL CHECK (state IN ('RESERVING','RESERVED','RELEASING','RELEASED','REJECTED')),
  reserve_tx  text,
  release_tx  text,
  error       text,
  created_ms  bigint NOT NULL,
  updated_ms  bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS allowed_transitions (from_status text, to_status text, PRIMARY KEY (from_status, to_status));
INSERT INTO allowed_transitions VALUES
 ('DRAFT','VALIDATED'),('DRAFT','CANCELLED'),('VALIDATED','OPEN'),('VALIDATED','CANCELLED'),
 ('OPEN','CLOSED'),('OPEN','CANCELLED'),('CLOSED','AWAITING_RESOLUTION'),('CLOSED','VOID'),
 ('AWAITING_RESOLUTION','RESOLVED'),('AWAITING_RESOLUTION','DISPUTED'),('AWAITING_RESOLUTION','VOID'),
 ('DISPUTED','AWAITING_RESOLUTION'),('DISPUTED','RESOLVED'),('DISPUTED','VOID')
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION markets_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'markets are append-only: delete forbidden'; END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.provider_market_id IS DISTINCT FROM OLD.provider_market_id OR NEW.condition_id IS DISTINCT FROM OLD.condition_id
     OR NEW.category IS DISTINCT FROM OLD.category OR NEW.market_type IS DISTINCT FROM OLD.market_type
     OR NEW.spec IS DISTINCT FROM OLD.spec OR NEW.metadata_hash IS DISTINCT FROM OLD.metadata_hash THEN
    RAISE EXCEPTION 'market % identity/spec is immutable', OLD.id;
  END IF;
  IF OLD.status IN ('RESOLVED','VOID','CANCELLED') AND (NEW.status IS DISTINCT FROM OLD.status
     OR NEW.payout_vector IS DISTINCT FROM OLD.payout_vector) THEN
    RAISE EXCEPTION 'market % is finalized (%): no further change', OLD.id, OLD.status;
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT EXISTS
     (SELECT 1 FROM allowed_transitions WHERE from_status = OLD.status AND to_status = NEW.status) THEN
    RAISE EXCEPTION 'illegal transition % -> %', OLD.status, NEW.status;
  END IF;
  IF OLD.payout_vector IS NOT NULL AND NEW.payout_vector IS DISTINCT FROM OLD.payout_vector THEN
    RAISE EXCEPTION 'payout vector already set for %', OLD.id;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS markets_guard_trg ON markets;
CREATE TRIGGER markets_guard_trg BEFORE UPDATE OR DELETE ON markets FOR EACH ROW EXECUTE FUNCTION markets_guard();

CREATE OR REPLACE FUNCTION events_append_only() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'market_events is append-only'; END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS events_append_only_trg ON market_events;
CREATE TRIGGER events_append_only_trg BEFORE UPDATE OR DELETE ON market_events FOR EACH ROW EXECUTE FUNCTION events_append_only();

-- Phase 4.5: results of listed markets (written BEFORE the result is sent to the chain) and the owner's own decisions for results the automatic checks refuse. Both are final once written.
CREATE TABLE IF NOT EXISTS listed_decisions (market_id text PRIMARY KEY, payout_yes integer NOT NULL CHECK (payout_yes BETWEEN 0 AND 1000000), evidence jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS owner_approvals (approval_id text PRIMARY KEY, market_id text NOT NULL UNIQUE, ask jsonb NOT NULL, payout_yes integer CHECK (payout_yes BETWEEN 0 AND 1000000), asked_at_ms bigint NOT NULL, decided_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE OR REPLACE FUNCTION decisions_final() RETURNS trigger AS $$
BEGIN
  IF TG_TABLE_NAME = 'listed_decisions' THEN RAISE EXCEPTION 'a stored result is final'; END IF;
  IF TG_OP = 'DELETE' OR OLD.payout_yes IS NOT NULL OR NEW.market_id IS DISTINCT FROM OLD.market_id OR NEW.approval_id IS DISTINCT FROM OLD.approval_id THEN RAISE EXCEPTION 'an owner decision is final'; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS listed_decisions_final ON listed_decisions; CREATE TRIGGER listed_decisions_final BEFORE UPDATE OR DELETE ON listed_decisions FOR EACH ROW EXECUTE FUNCTION decisions_final();
DROP TRIGGER IF EXISTS owner_approvals_final ON owner_approvals; CREATE TRIGGER owner_approvals_final BEFORE UPDATE OR DELETE ON owner_approvals FOR EACH ROW EXECUTE FUNCTION decisions_final();
`;
