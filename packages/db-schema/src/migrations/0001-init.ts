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
  role text NOT NULL DEFAULT 'operator' CHECK (role IN ('owner', 'operator')),
  admitted_at timestamptz NOT NULL
);

CREATE TABLE workers (
  id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{12}$'),
  operator_id uuid NOT NULL REFERENCES operators,
  machine_key_id digest NOT NULL UNIQUE,
  supplier_account text NOT NULL,
  enrollment jsonb NOT NULL,
  advertisement jsonb,
  last_seen_at timestamptz,
  drained_at timestamptz,
  drained_by uuid REFERENCES operators,
  revoked_at timestamptz,
  CHECK ((drained_at IS NULL) = (drained_by IS NULL)),
  CHECK (id = left(machine_key_id, 12))
);
COMMENT ON COLUMN workers.supplier_account IS
  'Who would be paid; the operator handle unless set otherwise. Private to the node (SPEC §2).';
COMMENT ON COLUMN workers.advertisement IS 'The current one; null until the first poll (SPEC §6.5).';
COMMENT ON COLUMN workers.last_seen_at IS 'Its last signed request; null before the first.';
COMMENT ON COLUMN workers.drained_at IS
  'Set while it gets no new ticket. It finishes the one it holds (SPEC §8.1).';

CREATE TABLE invites (
  token_sha digest PRIMARY KEY,
  role text NOT NULL CHECK (role IN ('owner', 'operator')),
  created_by uuid REFERENCES operators,
  for_operator uuid REFERENCES operators,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_by uuid REFERENCES operators,
  CHECK (role = 'operator' OR created_by IS NULL),
  CHECK (for_operator IS NULL OR created_by IS NULL)
);
COMMENT ON COLUMN invites.token_sha IS
  'Invites, sessions and enrollment tokens are stored only as the SHA-256 of their text.';
COMMENT ON COLUMN invites.created_by IS
  'Null when made on the command line, the only place an owner can be invited (SPEC §4.2).';

COMMENT ON COLUMN invites.for_operator IS
  'Set when it adds a passkey to this account instead of making one (SPEC §4.3).';

CREATE TABLE passkeys (
  credential_id text PRIMARY KEY,
  operator_id uuid NOT NULL REFERENCES operators,
  public_key bytea NOT NULL,
  counter bigint NOT NULL CHECK (counter >= 0),
  transports text[] NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX passkeys_operator ON passkeys (operator_id);

CREATE TABLE challenges (
  challenge text PRIMARY KEY,
  purpose text NOT NULL
    CHECK (purpose IN ('sign-up', 'sign-in', 'confirm-enrollment', 'revoke-worker')),
  operator_id uuid REFERENCES operators,
  subject text,
  expires_at timestamptz NOT NULL,
  CHECK ((purpose IN ('sign-up', 'sign-in')) = (operator_id IS NULL)),
  CHECK ((purpose = 'sign-in') = (subject IS NULL))
);
COMMENT ON TABLE challenges IS 'WebAuthn challenges not yet answered. Each is deleted by its first answer.';
COMMENT ON COLUMN challenges.subject IS
  'What the answer approves: the handle, the enrollment id or the worker id.';

CREATE TABLE sessions (
  token_sha digest PRIMARY KEY,
  operator_id uuid NOT NULL REFERENCES operators,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE enrollment_tokens (
  token_sha digest PRIMARY KEY,
  operator_id uuid NOT NULL REFERENCES operators,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  UNIQUE (token_sha, operator_id)
);
COMMENT ON COLUMN enrollment_tokens.used_at IS
  'The first request that carried it, even one that was refused (SPEC §4.3).';

CREATE TABLE enrollments (
  id uuid PRIMARY KEY,
  token_sha digest NOT NULL UNIQUE,
  operator_id uuid NOT NULL,
  machine_key_id digest GENERATED ALWAYS AS (machine->>'machineKeyId') STORED NOT NULL,
  machine jsonb NOT NULL,
  address text NOT NULL,
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'confirmed', 'discarded', 'voided')),
  requested_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  ended_at timestamptz,
  assertion jsonb,
  FOREIGN KEY (token_sha, operator_id) REFERENCES enrollment_tokens (token_sha, operator_id),
  CHECK ((state = 'confirmed') = (assertion IS NOT NULL)),
  CHECK ((state IN ('discarded', 'voided')) = (ended_at IS NOT NULL))
);
CREATE INDEX enrollments_key ON enrollments (machine_key_id, requested_at);
COMMENT ON TABLE enrollments IS
  'Machines that asked to join (SPEC §4.3). Unique token_sha: a token admits one request.';
COMMENT ON COLUMN enrollments.machine IS 'The request without its token, signature and time.';
COMMENT ON COLUMN enrollments.state IS
  'A pending one past expires_at is over. Voided: a second request came with its token.';
COMMENT ON COLUMN enrollments.assertion IS
  'The passkey assertion that confirmed the words. Private: the record holds its digest (SPEC §6.4).';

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
CREATE INDEX tickets_worker ON tickets (worker_id, issued_at);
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

CREATE FUNCTION announce() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'enrollments' THEN PERFORM pg_notify('console', 'enrollments:' || NEW.operator_id);
    WHEN 'workers' THEN PERFORM pg_notify('console', 'workers:' || NEW.operator_id);
    WHEN 'tickets' THEN
      PERFORM pg_notify('console', view || ':' || w.operator_id)
        FROM workers w, unnest(ARRAY['tickets', 'workers']) view WHERE w.id = NEW.worker_id;
    WHEN 'jobs' THEN PERFORM pg_notify('console', 'jobs:');
    WHEN 'usage_records' THEN PERFORM pg_notify('console', 'usage:');
  END CASE;
  RETURN NULL;
END $$;
COMMENT ON FUNCTION announce IS
  'Says which console view changed, and for which operator (SPEC §9.2). A trigger, so that the command line announces too.';
CREATE TRIGGER announce AFTER INSERT OR UPDATE ON enrollments
  FOR EACH ROW EXECUTE FUNCTION announce();
CREATE TRIGGER announce AFTER INSERT OR UPDATE ON workers
  FOR EACH ROW EXECUTE FUNCTION announce();
CREATE TRIGGER announce AFTER INSERT OR UPDATE ON tickets
  FOR EACH ROW EXECUTE FUNCTION announce();
CREATE TRIGGER announce AFTER INSERT OR UPDATE ON jobs
  FOR EACH ROW EXECUTE FUNCTION announce();
CREATE TRIGGER announce AFTER INSERT ON usage_records
  FOR EACH ROW EXECUTE FUNCTION announce();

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
