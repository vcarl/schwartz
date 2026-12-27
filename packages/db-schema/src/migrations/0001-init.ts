import { Effect } from "effect"
import { SqlClient } from "effect/sql"

/**
 * Columns generated from a jsonb document exist to be constrained and joined on. Generating them
 * means that they cannot disagree with the signed or recorded document.
 */
const DDL = `
CREATE DOMAIN digest AS text CHECK (VALUE ~ '^[0-9a-f]{64}$');

CREATE FUNCTION refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END $$;

CREATE TABLE operators (
  id uuid PRIMARY KEY,
  handle text NOT NULL UNIQUE,
  admitted_at timestamptz NOT NULL
);

CREATE TABLE workers (
  id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{12}$'),
  operator_id uuid NOT NULL REFERENCES operators,
  machine_key_id digest NOT NULL UNIQUE,
  supplier_account text NOT NULL,
  enrollment jsonb NOT NULL,
  advertisement jsonb,
  revoked_at timestamptz,
  CHECK (id = left(machine_key_id, 12))
);
COMMENT ON COLUMN workers.supplier_account IS
  'Who would be paid; the operator handle unless set otherwise. Private to the node (SPEC §2).';
COMMENT ON COLUMN workers.advertisement IS 'The current one; null until the first poll (SPEC §6.5).';

CREATE TABLE runtime_builds (
  digest digest PRIMARY KEY,
  added_at timestamptz NOT NULL
);

CREATE TABLE model_specs (
  digest digest PRIMARY KEY,
  spec jsonb NOT NULL,
  added_at timestamptz NOT NULL
);

CREATE TABLE jobs (
  id uuid PRIMARY KEY,
  requester text NOT NULL,
  requester_reference text NOT NULL,
  workload text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('requested', 'recheck', 'canary', 'calibration')),
  model_spec_digest digest NOT NULL REFERENCES model_specs,
  release jsonb NOT NULL,
  requires_attestation text NOT NULL CHECK (requires_attestation IN ('apple', 'none')),
  samples integer NOT NULL CHECK (samples > 0),
  token_limit integer NOT NULL CHECK (token_limit > 0),
  deadline timestamptz,
  service_class text NOT NULL CHECK (service_class IN ('firm', 'interruptible')),
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'leased', 'accepted', 'abandoned')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  attempt_limit integer NOT NULL DEFAULT 5,
  queued_at timestamptz NOT NULL,
  UNIQUE (requester, requester_reference),
  CHECK (attempts <= attempt_limit)
);
CREATE INDEX jobs_queue ON jobs (queued_at) WHERE state = 'queued';
COMMENT ON COLUMN jobs.attempts IS
  'Tickets issued so far. Never falls: ticket attempt numbers come from it.';
COMMENT ON COLUMN jobs.attempt_limit IS
  'At this many attempts the job is abandoned; the owner''s re-queue raises it by 5 (SPEC §4.6).';
COMMENT ON COLUMN jobs.queued_at IS 'When it last entered the queue.';

CREATE TABLE job_items (
  job_id uuid NOT NULL REFERENCES jobs,
  position integer NOT NULL CHECK (position >= 0),
  item_key text NOT NULL,
  input_digest digest NOT NULL,
  scorer jsonb NOT NULL,
  PRIMARY KEY (job_id, position),
  UNIQUE (job_id, item_key),
  UNIQUE (job_id, input_digest)
);
COMMENT ON COLUMN job_items.scorer IS
  'Holds the expected answer. Never sent to a worker (SPEC §3.5).';

CREATE TABLE tickets (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES jobs,
  worker_id text NOT NULL REFERENCES workers,
  attempt integer NOT NULL CHECK (attempt >= 1),
  digest digest NOT NULL UNIQUE,
  ticket jsonb NOT NULL,
  issued_at timestamptz NOT NULL,
  lease_expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  progress integer NOT NULL DEFAULT 0 CHECK (progress >= 0),
  state text NOT NULL DEFAULT 'live'
    CHECK (state IN ('live', 'accepted', 'rejected', 'expired', 'released', 'cancelled')),
  ended_at timestamptz,
  UNIQUE (job_id, attempt),
  CHECK ((state = 'live') = (ended_at IS NULL))
);
CREATE UNIQUE INDEX tickets_one_live_per_job ON tickets (job_id) WHERE state = 'live';
CREATE UNIQUE INDEX tickets_one_live_per_worker ON tickets (worker_id) WHERE state = 'live';
CREATE INDEX tickets_lease ON tickets (lease_expires_at) WHERE state = 'live';
COMMENT ON COLUMN tickets.accepted_at IS 'The first heartbeat, which accepts the ticket (SPEC §4.6).';
COMMENT ON COLUMN tickets.lease_expires_at IS
  'acceptBy until the first heartbeat, then moved by each one; never past expiresAt.';

CREATE TABLE coordinator_alive (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  at timestamptz NOT NULL
);
COMMENT ON TABLE coordinator_alive IS
  'When the coordinator last wrote here. It writes every second, so a gap is an outage (SPEC §5.5).';

CREATE TABLE log_entries (
  index integer GENERATED ALWAYS AS ((entry->>'index')::integer) STORED PRIMARY KEY,
  prev_hash digest GENERATED ALWAYS AS (entry->>'prevHash') STORED NOT NULL UNIQUE,
  hash digest GENERATED ALWAYS AS (entry->>'hash') STORED NOT NULL UNIQUE,
  entry jsonb NOT NULL,
  CHECK ((index = 0) = (prev_hash = repeat('0', 64)))
);
COMMENT ON TABLE log_entries IS
  'The transparency log (SPEC §6.6). Unique prev_hash: the chain cannot fork.';

CREATE TABLE receipts (
  ticket_id uuid PRIMARY KEY REFERENCES tickets,
  receipt jsonb NOT NULL,
  result_digest digest GENERATED ALWAYS AS (receipt->>'resultDigest') STORED NOT NULL,
  verdict text GENERATED ALWAYS AS (receipt->>'verdict') STORED NOT NULL,
  log_index integer GENERATED ALWAYS AS ((receipt->>'logIndex')::integer) STORED NOT NULL UNIQUE
    REFERENCES log_entries
);
CREATE UNIQUE INDEX receipts_result_accepted_once ON receipts (result_digest)
  WHERE verdict = 'accepted';

CREATE TABLE executions (
  digest digest PRIMARY KEY,
  ticket_id uuid NOT NULL REFERENCES tickets,
  input_digest digest NOT NULL,
  sample integer NOT NULL CHECK (sample >= 0),
  UNIQUE (ticket_id, input_digest, sample)
);
COMMENT ON TABLE executions IS
  'Every execution digest accepted: the replay index (SPEC §4.6).';

CREATE TABLE grades (
  execution_digest digest NOT NULL REFERENCES executions,
  scorer_digest digest NOT NULL,
  score double precision NOT NULL CHECK (score BETWEEN 0 AND 1),
  detail text,
  graded_at timestamptz NOT NULL,
  PRIMARY KEY (execution_digest, scorer_digest)
);

CREATE TABLE usage_records (
  record jsonb NOT NULL,
  record_id uuid GENERATED ALWAYS AS ((record->>'recordId')::uuid) STORED PRIMARY KEY,
  corrects uuid GENERATED ALWAYS AS ((record->>'corrects')::uuid) STORED UNIQUE,
  ticket_id uuid GENERATED ALWAYS AS ((record->>'ticketId')::uuid) STORED NOT NULL
    REFERENCES tickets,
  job_id uuid GENERATED ALWAYS AS ((record->>'jobId')::uuid) STORED NOT NULL REFERENCES jobs,
  UNIQUE (record_id, ticket_id),
  FOREIGN KEY (corrects, ticket_id) REFERENCES usage_records (record_id, ticket_id)
);
CREATE UNIQUE INDEX usage_records_one_original ON usage_records (ticket_id)
  WHERE corrects IS NULL;
CREATE INDEX usage_records_job ON usage_records (job_id);
COMMENT ON TABLE usage_records IS
  'Private to the node (SPEC §6.7). A correction names the record it replaces, for the same ticket.';

CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON log_entries
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON receipts
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON executions
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON grades
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON usage_records
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
`

/** The verifier's failed sandbox tries per answer, kept across restarts (SPEC §5.2 boundary 3). */
const VERIFIER_DDL = `
CREATE TABLE scorer_tries (
  key digest PRIMARY KEY,
  tries integer NOT NULL CHECK (tries > 0)
);
`

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  // The driver takes one statement per query; a DO block is one statement.
  yield* sql.unsafe(`DO $migration$ BEGIN ${DDL} ${VERIFIER_DDL} END $migration$`)
})
