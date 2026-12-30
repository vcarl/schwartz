/**
 * Which worker may take which job (SPEC §5.4 step 3), and why nobody takes a queued one (SPEC §8.2
 * step 3). Both read `conditions`, so that what the owner is told is what matching does.
 */
import { OFFLINE_AFTER_MS } from "@schwartz/contracts/console"
import { Effect, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { iso, now, Settings } from "./node.ts"
import { rowsOf } from "./sql.ts"

/** The registered builds that a row `w` of `workers` has for the family of a row `m` of `model_specs`. */
export const usableBuilds = Effect.map(
  SqlClient.SqlClient,
  (sql) => sql`FROM runtime_builds r WHERE r.family = m.spec->>'runtimeFamily'
    AND w.advertisement->'runtimeBuilds' ? r.digest::text`,
)

/** So many tickets in a row without an accepted result pause a worker (SPEC §4.6). */
const FAILURES = 3
const LONGEST_PAUSE_MS = 24 * 3600 * 1_000
/** The doubling reaches the longest pause before this many, so older tickets need no look. */
const NEWEST_TICKETS = 12

/**
 * When each worker was last resumed, which forgives what failed before.
 * ponytail: in memory, so a restart of the coordinator forgets it, and the command line does not know
 * it. A resumed worker soon ends a ticket, which settles it; else store it on `workers`.
 */
export const resumedAt = new Map<string, number>()

/** The pause of a row `w` of `workers`: one row with `failures` and `until`, which may be past, or none. */
export const pauseOf = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const { retryMs } = yield* Settings
  const resumed = JSON.stringify(
    Object.fromEntries([...resumedAt].map(([id, at]) => [id, iso(at)])),
  )
  return sql`SELECT count(*)::integer AS failures,
      max(ended_at) + interval '1 millisecond' * least(${LONGEST_PAUSE_MS}::double precision,
        ${retryMs}::double precision * 2 ^ (count(*) - ${FAILURES}::integer)) AS until
    FROM (
      SELECT t.ended_at,
        count(*) FILTER (WHERE t.state = 'accepted') OVER (ORDER BY t.issued_at DESC) AS accepted
      FROM tickets t WHERE t.worker_id = w.id AND t.state NOT IN ('live', 'cancelled')
      ORDER BY t.issued_at DESC LIMIT ${NEWEST_TICKETS}
    ) newest
    WHERE accepted = 0
      AND ended_at > coalesce((${resumed}::jsonb ->> w.id)::timestamptz, '-infinity')
    HAVING count(*) >= ${FAILURES}`
})

/** Between a worker `w` and a job `j` with its model spec `m`. The worker may take it if all hold. */
export const conditions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const { retryMs } = yield* Settings
  const at = yield* now
  return {
    attested: sql`(j.requires_attestation = 'none'
      OR j.requires_attestation = w.enrollment->'attestation'->>'tier')`,
    build: sql`EXISTS (SELECT 1 ${yield* usableBuilds})`,
    holds: sql`w.advertisement->'modelSpecs' ? j.model_spec_digest::text`,
    online: sql`(w.advertisement->'availability'->>'status' = 'online'
      AND w.last_seen_at > ${iso(at - OFFLINE_AFTER_MS)})`,
    undrained: sql`w.drained_at IS NULL`,
    /** SPEC §4.6: one failing worker cannot use up the attempts of every job. */
    trusted: sql`NOT EXISTS (SELECT 1 FROM (${yield* pauseOf}) p WHERE p.until > ${iso(at)})`,
    /** SPEC §4.6: one worker cannot use up a job's attempts at once. */
    rested: sql`NOT EXISTS (
      SELECT 1 FROM tickets t WHERE t.job_id = j.id AND t.worker_id = w.id
        AND t.state IN ('released', 'rejected', 'expired')
        AND t.ended_at > ${iso(at - retryMs)})`,
  }
})

const Tally = Schema.Struct({
  jobId: Schema.String,
  retired: Schema.Boolean,
  requiresAttestation: Schema.String,
  family: Schema.String,
  /** How many workers meet the conditions that each name says, and those before it. */
  attested: Schema.Int,
  build: Schema.Int,
  holds: Schema.Int,
  both: Schema.Int,
  offline: Schema.Int,
  drained: Schema.Int,
  failing: Schema.Int,
  paused: Schema.Int,
  ready: Schema.Int,
})

const sentence = (t: typeof Tally.Type): string => {
  if (t.retired)
    return "its model spec is in an old format, which this node no longer runs: add the model and the job again"
  if (t.ready > 0) return `waiting for a worker: ${t.ready} can take it`
  if (t.attested === 0 && t.requiresAttestation !== "none")
    return `it needs a worker with ${t.requiresAttestation} attestation, and there is none`
  if (t.build === 0) return `no worker has a registered build for its runtime family, ${t.family}`
  if (t.holds === 0) return "no worker holds this model"
  if (t.both === 0)
    return `no worker that holds this model has a registered build for its runtime family, ${t.family}`
  const why = [
    [t.offline, "offline"],
    [t.drained, "drained"],
    [t.failing, "paused because its last tickets all failed"],
    [t.paused, "in the pause after failing this job"],
  ] as const
  return `every worker that could take it is unavailable: ${why
    .flatMap(([n, state]) => (n === 0 ? [] : [`${n} ${state}`]))
    .join(", ")}`
}

export interface Reason {
  readonly text: string
  /** A worker can take it, so it only has to wait. */
  readonly ready: boolean
}

/**
 * For the owner: why each of these jobs has not started, by job id. Only for those that are queued,
 * or that can never be again because their model spec is retired. It names no worker.
 */
export const reasonsFor = Effect.fnUntraced(function* (jobIds: ReadonlyArray<string>) {
  const sql = yield* SqlClient.SqlClient
  const c = yield* conditions
  const rows = yield* rowsOf(Tally)(sql`
    SELECT j.id AS job_id, m.retired, j.requires_attestation, m.spec->>'runtimeFamily' AS family,
      count(w.id) FILTER (WHERE is_attested)::integer AS attested,
      count(w.id) FILTER (WHERE is_attested AND has_build)::integer AS build,
      count(w.id) FILTER (WHERE is_attested AND holds_model)::integer AS holds,
      count(w.id) FILTER (WHERE matches)::integer AS both,
      count(w.id) FILTER (WHERE matches AND is_online IS NOT TRUE)::integer AS offline,
      count(w.id) FILTER (WHERE matches AND is_online AND NOT is_undrained)::integer AS drained,
      count(w.id) FILTER (WHERE matches AND is_online AND is_undrained AND NOT is_trusted)::integer
        AS failing,
      count(w.id) FILTER (WHERE matches AND is_online AND is_undrained AND is_trusted
        AND NOT is_rested)::integer AS paused,
      count(w.id) FILTER (WHERE is_ready)::integer AS ready
    FROM jobs j
    JOIN model_specs m ON m.digest = j.model_spec_digest
    LEFT JOIN workers w ON w.revoked_at IS NULL
    CROSS JOIN LATERAL (
      SELECT ${c.attested} AS is_attested, ${c.build} AS has_build, ${c.holds} AS holds_model,
        ${sql.and([c.attested, c.build, c.holds])} AS matches,
        ${c.online} AS is_online, ${c.undrained} AS is_undrained,
        ${c.trusted} AS is_trusted, ${c.rested} AS is_rested,
        ${sql.and(Object.values(c))} AS is_ready
    ) facts
    WHERE j.id IN ${sql.in(jobIds)}
      AND (j.state = 'queued' OR (j.state = 'abandoned' AND m.retired))
    GROUP BY j.id, m.digest`)
  return new Map(
    rows.map((t): [string, Reason] => [
      t.jobId,
      { text: sentence(t), ready: !t.retired && t.ready > 0 },
    ]),
  )
})
