import { Effect } from "effect"
import { SqlClient } from "effect/sql"

/**
 * The token limit moves to the job, and builds and sources out of the model spec (SPEC §2, §7.2).
 * Nothing signed or recorded is rewritten: a spec in the old format keeps its row and its digest, and
 * is retired. Its jobs can no longer run, so those that waited or ran are abandoned, and a live ticket
 * is cancelled with its usage record (SPEC §6.7).
 */
const DDL = `
ALTER TABLE runtime_builds ADD COLUMN family text;
COMMENT ON COLUMN runtime_builds.family IS
  'The runtime family whose model specs it runs (SPEC §4.5). Null if it was added before families were recorded and the specs that named it did not agree on one, or there were none: it serves nothing until it is added again.';
UPDATE runtime_builds r SET family = known.family
  FROM (
    SELECT b.digest, min(m.spec->>'runtimeFamily') AS family
    FROM model_specs m, jsonb_array_elements_text(m.spec->'runtimeBuilds') AS b(digest)
    GROUP BY b.digest HAVING count(DISTINCT m.spec->>'runtimeFamily') = 1
  ) known
  WHERE known.digest = r.digest;

ALTER TABLE model_specs
  ADD COLUMN sources jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN retired boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN model_specs.sources IS
  'Where workers download its weights (SPEC §5.4). Not part of the digest; adding the spec again replaces them.';
COMMENT ON COLUMN model_specs.retired IS
  'In a format this node no longer runs. Kept for the results that name it.';
UPDATE model_specs SET retired = true;

INSERT INTO usage_records (record)
  SELECT jsonb_build_object(
    'recordId', gen_random_uuid(),
    'corrects', NULL,
    'recordedAt', pg_temp.iso(now()),
    'node', t.ticket->'node',
    'requesterAccount', j.requester,
    'requesterReference', j.requester_reference,
    'operatorId', t.ticket->'operatorId',
    'workerId', w.id,
    'supplierAccount', w.supplier_account,
    'jobId', j.id,
    'ticketId', t.id,
    'attempt', t.attempt,
    'workload', j.workload,
    'purpose', j.purpose,
    'modelSpecDigest', t.ticket->'modelSpecDigest',
    'runtimeBuild', t.ticket->'runtimeBuild',
    'hardwareClass', w.enrollment->'hardwareClass',
    'attestationTier', w.enrollment->'attestation'->'tier',
    'tokenLimit', j.token_limit,
    'deadline', pg_temp.iso(j.deadline),
    'serviceClass', j.service_class,
    'quantities', jsonb_build_array(jsonb_build_object(
      'purpose', j.purpose,
      'executionsRequested',
        jsonb_array_length(t.ticket->'inputs') * (t.ticket->>'samples')::integer,
      'executionsCompleted', NULL,
      'executionsTruncated', NULL,
      'workerCounts', no_counts,
      'nodeCounts', no_counts)),
    'queuedAt', pg_temp.iso(j.queued_at),
    'leasedAt', t.ticket->'issuedAt',
    'startedAt', NULL,
    'finishedAt', NULL,
    'acceptedAt', NULL,
    'outcome', 'cancelled',
    'reason', 'the node was updated, and no longer runs model specs in this format')
  FROM tickets t
  JOIN jobs j ON j.id = t.job_id
  JOIN workers w ON w.id = t.worker_id
  CROSS JOIN (SELECT jsonb_build_object('inputTokens', NULL, 'cachedInputTokens', NULL,
    'outputTokens', NULL, 'reasoningTokens', NULL, 'computeSeconds', NULL) AS no_counts) n
  WHERE t.state = 'live';
UPDATE tickets SET state = 'cancelled', ended_at = now() WHERE state = 'live';
UPDATE jobs SET state = 'abandoned' WHERE state IN ('queued', 'leased');
`

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  // As `Date#toISOString` writes it, which is how records spell a time.
  yield* sql.unsafe(`CREATE FUNCTION pg_temp.iso(at timestamptz) RETURNS text LANGUAGE sql AS $$
    SELECT to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') $$`)
  yield* sql.unsafe(`DO $migration$ BEGIN ${DDL} END $migration$`)
})
