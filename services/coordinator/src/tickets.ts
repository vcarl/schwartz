/**
 * The job queue, leases and tickets (SPEC §4.6), and the usage record that ends each ticket
 * (SPEC §6.7).
 *
 * Every transaction takes its locks in one order: worker, ticket, log, job. Only `keepAlive` locks
 * several tickets, and then the jobs of those it ends: whoever holds a job never waits for a ticket.
 */
import { randomBytes, randomInt, randomUUID } from "node:crypto"
import {
  type Advertisement,
  BLAMELESS,
  decodeStrict,
  digestOf,
  type Execution,
  LIMITS,
  RequestRefused,
  type ResultHeader,
  signObject,
  type Ticket,
  TicketNotLive,
  type UsageCounts,
  UsageRecord,
} from "@schwartz/contracts"
import { JobItemRow, JobRow, ModelSpecRow, TicketRow, WorkerRow } from "@schwartz/db-schema"
import { Effect, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { conditions, currentPauses, usableBuilds } from "./matching.ts"
import { CoordinatorKey, iso, now, Settings } from "./node.ts"
import { rowsOf } from "./sql.ts"

/**
 * A longer silence than this from `keepAlive`, which runs every second, is an outage.
 * ponytail: a shorter one extends nothing; a lease has several heartbeats of slack for it.
 */
const OUTAGE_MS = 3_000

const aliveAt = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const [row] = yield* sql<{ at: Date }>`SELECT at FROM coordinator_alive`
  return row?.at.getTime() ?? null
})

/** Whether the coordinator went silent at `alive`, while this lease was live, and is only back at `at`. */
const cutShort = (row: TicketRow, at: number, alive: number | null) =>
  alive !== null && at - alive > OUTAGE_MS && row.leaseExpiresAt.getTime() > alive

/**
 * Whether a live ticket's lease has run out at `at`. Not if the coordinator went silent while the
 * lease was live: the silence is about to be added to it (SPEC §5.5).
 */
const lapsed = Effect.fnUntraced(function* (row: TicketRow, at: number) {
  if (row.leaseExpiresAt.getTime() > at) return false
  return !cutShort(row, at, yield* aliveAt) || Date.parse(row.ticket.expiresAt) <= at
})

/**
 * Records that the coordinator is up at the time it returns. If it was not, first extends every
 * lease that was live when it went silent by the length of the silence (SPEC §5.5). A ticket that
 * reached its hard expiry meanwhile ends here, while the outage is still known: it is no failure of the
 * worker. The record is in Postgres, so this covers a restart and a Postgres outage alike.
 *
 * No lease comes out longer than one granted now. That shortens nothing it owes: a lease granted
 * before the outage had at most a full grant left when it began. It matters for a lease granted
 * after the outage but before this ran, which would otherwise gain the whole outage.
 */
export const keepAlive = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const { acceptMs, leaseMs } = yield* Settings
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const alive = yield* aliveAt
      const at = yield* now
      const silence = alive === null ? 0 : at - alive
      if (alive !== null && silence > OUTAGE_MS) {
        yield* sql`UPDATE tickets
          SET lease_expires_at = greatest(lease_expires_at, least(
            lease_expires_at + ${silence}::double precision * interval '1 millisecond',
            CASE WHEN accepted_at IS NULL THEN ${iso(at + acceptMs)}::timestamptz
              ELSE ${iso(at + leaseMs)}::timestamptz END,
            (ticket->>'expiresAt')::timestamptz))
          WHERE state = 'live' AND lease_expires_at > ${iso(alive)}
            AND (ticket->>'expiresAt')::timestamptz > ${iso(at)}`
        // Others than those above: to change a ticket twice in one transaction can deadlock with a poll
        // that waits for it.
        const over = yield* rowsOf(TicketRow)(sql`SELECT * FROM tickets
          WHERE state = 'live' AND lease_expires_at > ${iso(alive)}
            AND (ticket->>'expiresAt')::timestamptz <= ${iso(at)} ORDER BY id FOR UPDATE`)
        yield* Effect.forEach(over, (row) => expire(row, at, alive), { discard: true })
        yield* Effect.logWarning(`the coordinator was down for ${silence} ms from ${iso(alive)}`)
      }
      yield* sql`INSERT INTO coordinator_alive ${sql.insert({ at: iso(at) })}
        ON CONFLICT (only_row) DO UPDATE SET at = excluded.at`
      return at
    }),
  )
})

/** Call inside a transaction: a revocation cannot commit until it ends. */
export const lockWorker = Effect.fnUntraced(function* (id: string) {
  const sql = yield* SqlClient.SqlClient
  const [worker] = yield* rowsOf(WorkerRow)(sql`SELECT * FROM workers WHERE id = ${id} FOR UPDATE`)
  if (worker === undefined) return yield* new RequestRefused({ reason: "unknown-key" })
  if (worker.revokedAt !== null) return yield* new RequestRefused({ reason: "revoked-key" })
  return worker
})

/**
 * Locks a worker's ticket, and fails unless its lease is live by coordinator time. The time is read
 * once the lock is held, so this holds whether or not the sweep has run.
 */
export const lockLiveTicket = Effect.fnUntraced(function* (workerId: string, digest: string) {
  const sql = yield* SqlClient.SqlClient
  const [found] = yield* sql<{ state: string }>`
    SELECT * FROM tickets WHERE digest = ${digest} AND worker_id = ${workerId} FOR UPDATE`
  const at = yield* now
  if (found?.state === "expired") return yield* new TicketNotLive({ reason: "expired" })
  // Only a live one is sure to read as a `TicketRow`: older ones have no token limit.
  if (found !== undefined && found.state !== "live")
    return yield* new TicketNotLive({ reason: "ended" })
  const [row] = yield* rowsOf(TicketRow)(Effect.succeed(found === undefined ? [] : [found]))
  if (row === undefined) return yield* new TicketNotLive({ reason: "unknown" })
  if (yield* lapsed(row, at)) return yield* new TicketNotLive({ reason: "expired" })
  return { row, at }
})

const NO_COUNTS: UsageCounts = {
  inputTokens: null,
  cachedInputTokens: null,
  outputTokens: null,
  reasoningTokens: null,
  computeSeconds: null,
}

/** A sum with an unknown term is unknown, not smaller. */
const sum = (xs: ReadonlyArray<number | null>): number | null =>
  xs.reduce((a, b) => (a === null || b === null ? null : a + b), 0)

/** Null when an execution shows work, or an error, but not the tokens it took. */
const countedTokens = ({ tokens, output, reasoning, rawOutput, error }: Execution) =>
  tokens.ids.length === 0 && (error !== null || `${output}${reasoning ?? ""}${rawOutput}` !== "")
    ? null
    : tokens.ids.length

/** What intake keeps of one execution. A result can be too large to hold whole. */
export interface ExecutionSummary
  extends Pick<Execution, "inputDigest" | "sample" | "finishReason" | "usage"> {
  readonly digest: string
  readonly wallTimeMs: number
  readonly countedTokens: number | null
}
export interface ResultSummary {
  readonly header: ResultHeader
  readonly digest: string
  readonly executions: ReadonlyArray<ExecutionSummary>
}

export const summarize = (e: Execution, digest: string): ExecutionSummary => ({
  digest,
  inputDigest: e.inputDigest,
  sample: e.sample,
  finishReason: e.finishReason,
  usage: e.usage,
  wallTimeMs: e.timing.wallTimeMs,
  countedTokens: countedTokens(e),
})

/** What the worker said, and what the node measured itself. Neither is ever used for the other. */
const quantityOf = (result: ResultSummary | null) => {
  if (result === null)
    return {
      executionsCompleted: null,
      executionsTruncated: null,
      workerCounts: NO_COUNTS,
      nodeCounts: NO_COUNTS,
    }
  const { executions } = result
  return {
    executionsCompleted: executions.filter((e) => e.finishReason !== "error").length,
    executionsTruncated: executions.filter((e) => e.finishReason === "length").length,
    workerCounts: {
      inputTokens: sum(executions.map((e) => e.usage.promptTokens)),
      cachedInputTokens: sum(executions.map((e) => e.usage.cachedPromptTokens)),
      outputTokens: sum(executions.map((e) => e.usage.completionTokens)),
      reasoningTokens: sum(executions.map((e) => e.usage.reasoningTokens)),
      computeSeconds: executions.reduce((ms, e) => ms + e.wallTimeMs, 0) / 1_000,
    },
    nodeCounts: { ...NO_COUNTS, outputTokens: sum(executions.map((e) => e.countedTokens)) },
  }
}

/**
 * Ends a live ticket: its state, its usage record and its job's next state, together. Call it
 * inside a transaction that holds the ticket's lock.
 */
export const endTicket = Effect.fnUntraced(function* (
  { ticket, attempt }: TicketRow,
  end: {
    readonly outcome: "accepted" | "rejected" | "expired" | "released" | "cancelled"
    readonly reason: string | null
    readonly at: number
    /** The submitted result, once it is known to be this ticket's. */
    readonly result: ResultSummary | null
  },
) {
  const sql = yield* SqlClient.SqlClient
  const at = iso(end.at)
  const [worker] = yield* rowsOf(WorkerRow)(
    sql`SELECT * FROM workers WHERE id = ${ticket.workerId}`,
  )
  const [job] = yield* rowsOf(JobRow)(sql`SELECT * FROM jobs WHERE id = ${ticket.jobId} FOR UPDATE`)
  if (worker === undefined || job === undefined) return yield* Effect.die("ticket without a job")

  const record = yield* decodeStrict(UsageRecord)({
    recordId: randomUUID(),
    corrects: null,
    recordedAt: at,
    node: ticket.node,
    requesterAccount: job.requester,
    requesterReference: job.requesterReference,
    operatorId: ticket.operatorId,
    workerId: worker.id,
    supplierAccount: worker.supplierAccount,
    jobId: job.id,
    ticketId: ticket.ticketId,
    attempt,
    workload: job.workload,
    purpose: job.purpose,
    modelSpecDigest: ticket.modelSpecDigest,
    runtimeBuild: ticket.runtimeBuild,
    hardwareClass: worker.enrollment.hardwareClass,
    attestationTier: worker.enrollment.attestation.tier,
    tokenLimit: job.tokenLimit,
    deadline: job.deadline?.toISOString() ?? null,
    serviceClass: job.serviceClass,
    quantities: [
      {
        purpose: job.purpose,
        executionsRequested: ticket.inputs.length * ticket.samples,
        ...quantityOf(end.result),
      },
    ],
    queuedAt: job.queuedAt.toISOString(),
    leasedAt: ticket.issuedAt,
    startedAt: end.result?.header.startedAt ?? null,
    finishedAt: end.result?.header.finishedAt ?? null,
    acceptedAt: end.outcome === "accepted" ? at : null,
    outcome: end.outcome,
    reason: end.reason,
  } satisfies UsageRecord)
  yield* sql`INSERT INTO usage_records ${sql.insert({ record: JSON.stringify(record) })}`
  yield* sql`UPDATE tickets SET state = ${end.outcome}, ended_at = ${at}
    WHERE id = ${ticket.ticketId}`
  if (end.outcome === "accepted")
    yield* sql`UPDATE jobs SET state = 'accepted' WHERE id = ${job.id}`
  else if (job.attempts >= job.attemptLimit)
    yield* sql`UPDATE jobs SET state = 'abandoned' WHERE id = ${job.id}`
  else yield* sql`UPDATE jobs SET state = 'queued', queued_at = ${at} WHERE id = ${job.id}`
})

/** `alive`: when the coordinator was last up before `at`. Its outage is no failure of the worker (SPEC §5.5). */
const expire = (row: TicketRow, at: number, alive: number | null) =>
  endTicket(row, {
    ...(cutShort(row, at, alive)
      ? { outcome: "cancelled", reason: "the node was down when the ticket ran out" }
      : {
          outcome: "expired",
          reason: row.acceptedAt === null ? "never accepted" : "the lease ran out",
        }),
    at,
    result: null,
  })

/**
 * Ends every ticket whose lease has run out, each in its own transaction. Judges them all by the
 * time `keepAlive` returned, so an outage in the middle of a sweep expires nothing.
 */
export const sweep = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const at = yield* keepAlive
  const expired = sql.withTransaction(
    Effect.gen(function* () {
      const [row] = yield* rowsOf(TicketRow)(
        sql`SELECT * FROM tickets WHERE state = 'live' AND lease_expires_at <= ${iso(at)}
          ORDER BY lease_expires_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
      )
      if (row !== undefined) yield* expire(row, at, at)
      return row !== undefined
    }),
  )
  while (yield* expired) {}
})

const Candidate = Schema.Struct({ ...JobRow.fields, runtimeBuild: Schema.String })

/**
 * Takes the oldest queued job this worker can run (SPEC §5.4), going by the advertisement just
 * stored. The row lock makes the claim atomic, and SKIP LOCKED sends concurrent polls to different
 * jobs.
 */
const claim = Effect.fnUntraced(function* (worker: WorkerRow) {
  const sql = yield* SqlClient.SqlClient
  const key = yield* CoordinatorKey
  const settings = yield* Settings
  const [job] = yield* rowsOf(Candidate)(sql`
    WITH pauses AS MATERIALIZED (${yield* currentPauses(worker.id)})
    SELECT j.*,
      (SELECT r.digest ${yield* usableBuilds} ORDER BY r.added_at DESC, r.digest LIMIT 1)
        AS runtime_build
    FROM jobs j
    JOIN model_specs m ON m.digest = j.model_spec_digest
    JOIN workers w ON w.id = ${worker.id}
    WHERE j.state = 'queued' AND ${sql.and(Object.values(yield* conditions))}
    ORDER BY j.queued_at, j.id
    LIMIT 1
    FOR UPDATE OF j SKIP LOCKED`)
  if (job === undefined) return null

  const items = yield* rowsOf(JobItemRow)(
    sql`SELECT * FROM job_items WHERE job_id = ${job.id} ORDER BY position`,
  )
  const at = yield* now
  const expiresAt = at + settings.ticketMs
  const acceptBy = Math.min(at + settings.acceptMs, expiresAt)
  const ticket: Ticket = signObject(key, {
    kind: "ticket",
    node: key.keyId,
    ticketId: randomUUID(),
    jobId: job.id,
    workload: job.workload,
    modelSpecDigest: job.modelSpecDigest,
    runtimeBuild: job.runtimeBuild,
    inputs: items.map((i) => i.inputDigest),
    samples: job.samples,
    maxTokens: job.tokenLimit,
    seeds: items.map(() => Array.from({ length: job.samples }, () => randomInt(2 ** 31))),
    release: job.release,
    workerId: worker.id,
    machineKeyId: worker.machineKeyId,
    operatorId: worker.operatorId,
    requiresAttestation: job.requiresAttestation,
    requester: job.requester,
    nonce: randomBytes(32).toString("base64url"),
    issuedAt: iso(at),
    acceptBy: iso(acceptBy),
    expiresAt: iso(expiresAt),
    coordinatorKeyId: key.keyId,
  })
  const attempt = job.attempts + 1
  yield* sql`UPDATE jobs SET state = 'leased', attempts = ${attempt} WHERE id = ${job.id}`
  yield* sql`INSERT INTO tickets ${sql.insert({
    id: ticket.ticketId,
    jobId: job.id,
    workerId: worker.id,
    attempt,
    digest: digestOf(ticket),
    ticket: JSON.stringify(ticket),
    issuedAt: ticket.issuedAt,
    leaseExpiresAt: ticket.acceptBy,
  })}`
  return ticket
})

/** The ticket this worker holds, or a new one, or null (SPEC §6.8). */
export const ticketFor = Effect.fnUntraced(function* (workerId: string, ad: Advertisement) {
  const sql = yield* SqlClient.SqlClient
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const worker = yield* lockWorker(workerId)
      yield* sql`UPDATE workers SET advertisement = ${JSON.stringify(ad)},
          last_seen_at = ${iso(yield* now)}
        WHERE id = ${workerId}`
      const [held] = yield* rowsOf(TicketRow)(
        sql`SELECT * FROM tickets WHERE worker_id = ${workerId} AND state = 'live' FOR UPDATE`,
      )
      if (held !== undefined) {
        const at = yield* now
        if (!(yield* lapsed(held, at))) return held.ticket
        yield* expire(held, at, yield* aliveAt)
      }
      return yield* claim(worker)
    }),
  )
})

/** Moves the lease, never past the ticket's hard expiry. The first one accepts the ticket. */
export const heartbeat = Effect.fnUntraced(function* (
  workerId: string,
  digest: string,
  progress: number,
) {
  const sql = yield* SqlClient.SqlClient
  const { leaseMs } = yield* Settings
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const { row, at } = yield* lockLiveTicket(workerId, digest)
      const lease = iso(Math.min(at + leaseMs, Date.parse(row.ticket.expiresAt)))
      yield* sql`UPDATE tickets SET lease_expires_at = ${lease},
          accepted_at = coalesce(accepted_at, ${iso(at)}),
          progress = ${Math.min(progress, LIMITS.executions)}
        WHERE id = ${row.id}`
      return lease
    }),
  )
})

export const release = Effect.fnUntraced(function* (
  workerId: string,
  digest: string,
  reason: string,
) {
  const sql = yield* SqlClient.SqlClient
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const { row, at } = yield* lockLiveTicket(workerId, digest)
      // SPEC §4.6: gives the attempt back, or an outage of storage would abandon every job.
      if (Object.values<string>(BLAMELESS).includes(reason))
        yield* sql`UPDATE jobs SET attempt_limit = attempt_limit + 1 WHERE id = ${row.jobId}`
      yield* endTicket(row, { outcome: "released", reason, at, result: null })
    }),
  )
})

export const modelSpecOf = Effect.fnUntraced(function* (digest: string) {
  const sql = yield* SqlClient.SqlClient
  const [row] = yield* rowsOf(ModelSpecRow)(sql`SELECT * FROM model_specs WHERE digest = ${digest}`)
  return row === undefined ? yield* Effect.die("ticket for an unknown model spec") : row.spec
})

/** The specs of the families that these builds are registered for (SPEC §4.5, §6.8). */
export const modelsFor = Effect.fnUntraced(function* (runtimeBuilds: ReadonlyArray<string>) {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* rowsOf(ModelSpecRow)(
    sql`SELECT m.* FROM model_specs m
      WHERE NOT m.retired AND m.spec->>'runtimeFamily' IN (
        SELECT r.family FROM runtime_builds r WHERE r.digest IN ${sql.in(runtimeBuilds)})
      ORDER BY m.added_at DESC, m.digest LIMIT 1000`,
  )
  return rows.map(({ spec, sources }) => ({ modelSpec: spec, weightsSources: sources }))
})
