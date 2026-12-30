/**
 * What the console shows. Every query names its columns: an operator never sees a job's purpose,
 * scorers, a supplier account or a usage record (SPEC §3.10, §6.7).
 */
import { PgClient } from "@effect/sql-pg"
import {
  Advertisement,
  EnrollmentRecord,
  Purpose,
  Receipt,
  ReleaseRef,
  UpdateStatusRequest,
  UsageCounts,
} from "@schwartz/contracts"
import {
  type ConsoleEvent,
  CurrentOperator,
  type JobSummary,
  type Role,
  type TicketSummary,
  UsageSummary,
  type WorkerSummary,
} from "@schwartz/contracts/console"
import { JobState, StoredTicket, TicketState } from "@schwartz/db-schema"
import { type Cause, Context, Effect, Layer, Queue, Schedule, Schema, Stream } from "effect"
import { SqlClient } from "effect/sql"
import { liveSessions, sessionSha } from "./access.ts"
import { pauseOf, reasonsFor } from "./matching.ts"
import { iso, now } from "./node.ts"
import { rowsOf } from "./sql.ts"

const NEWEST = 200
const monthAgo = Effect.map(now, (at) => iso(at - 30 * 24 * 3600 * 1_000))
const Time = Schema.Date
const time = (date: Date | null) => date?.toISOString() ?? null

/** Rows of `workers w` that this session may see: the owner every one, an operator their own. */
const visible = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const { role, operatorId } = yield* CurrentOperator
  return sql`(${role === "owner"}::boolean OR w.operator_id = ${operatorId})`
})

const WorkerView = Schema.Struct({
  operatorHandle: Schema.String,
  enrollment: EnrollmentRecord,
  advertisement: Schema.NullOr(Advertisement),
  lastSeenAt: Schema.NullOr(Time),
  drainedAt: Schema.NullOr(Time),
  drainedBy: Schema.NullOr(Schema.String),
  revokedAt: Schema.NullOr(Time),
  updateStatus: Schema.NullOr(UpdateStatusRequest),
  ticket: Schema.NullOr(StoredTicket),
  progress: Schema.NullOr(Schema.Int),
  leaseExpiresAt: Schema.NullOr(Time),
  failures: Schema.NullOr(Schema.Int),
  until: Schema.NullOr(Time),
  accepted: Schema.Int,
  rejected: Schema.Int,
  expired: Schema.Int,
})

export const workers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* rowsOf(WorkerView)(sql`
    SELECT o.handle AS operator_handle, w.enrollment, w.advertisement,
      w.last_seen_at, w.drained_at, d.handle AS drained_by, w.revoked_at,
      w.update_status, t.ticket, t.progress, t.lease_expires_at, p.*, ended.*
    FROM workers w
    JOIN operators o ON o.id = w.operator_id
    LEFT JOIN operators d ON d.id = w.drained_by
    LEFT JOIN tickets t ON t.worker_id = w.id AND t.state = 'live'
    LEFT JOIN LATERAL (${yield* pauseOf}) p ON p.until > ${iso(yield* now)}
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE e.state = 'accepted')::integer AS accepted,
        count(*) FILTER (WHERE e.state = 'rejected')::integer AS rejected,
        count(*) FILTER (WHERE e.state = 'expired')::integer AS expired
      FROM tickets e WHERE e.worker_id = w.id AND e.ended_at > ${yield* monthAgo}
    ) ended
    WHERE ${yield* visible}
    ORDER BY w.revoked_at IS NOT NULL, o.handle, w.id`)
  const digests = rows.flatMap((r) => [
    ...(r.advertisement?.modelSpecs ?? []),
    ...(r.ticket === null ? [] : [r.ticket.modelSpecDigest]),
  ])
  const named = yield* sql<{ digest: string; name: string }>`
    SELECT digest, spec->>'name' AS name FROM model_specs
    WHERE digest IN ${sql.in([...new Set(digests)])}`
  const names = new Map(named.map((m) => [m.digest, m.name]))
  const model = (digest: string) => ({ digest, name: names.get(digest) ?? null })
  return rows.map((r): WorkerSummary => {
    const { enrollment, advertisement: ad, ticket } = r
    return {
      workerId: enrollment.workerId,
      operatorHandle: r.operatorHandle,
      platform: enrollment.platform,
      hardwareProfile: enrollment.hardwareProfile,
      hardwareClass: enrollment.hardwareClass,
      attestationTier: enrollment.attestation.tier,
      enrolledAt: enrollment.enrolledAt,
      lastSeenAt: time(r.lastSeenAt),
      drainedAt: time(r.drainedAt),
      drainedBy: r.drainedBy,
      pause:
        r.failures === null || r.until === null
          ? null
          : { failures: r.failures, until: r.until.toISOString() },
      revokedAt: time(r.revokedAt),
      advertisement:
        ad === null
          ? null
          : {
              status: ad.availability.status,
              region: ad.region,
              runtimeBuilds: ad.runtimeBuilds,
              models: ad.modelSpecs.map(model),
              maxMemoryForJobs: ad.maxMemoryForJobs,
              signedAt: ad.signedAt,
            },
      currentTicket:
        ticket === null || r.leaseExpiresAt === null
          ? null
          : {
              ticketId: ticket.ticketId,
              model: model(ticket.modelSpecDigest),
              progress: r.progress ?? 0,
              executions: ticket.inputs.length * ticket.samples,
              issuedAt: ticket.issuedAt,
              leaseExpiresAt: r.leaseExpiresAt.toISOString(),
            },
      update: r.updateStatus && {
        commit: r.updateStatus.commit,
        mode: r.updateStatus.mode,
        state: r.updateStatus.state,
        signedAt: r.updateStatus.signedAt,
      },
      last30Days: { accepted: r.accepted, rejected: r.rejected, expired: r.expired },
    }
  })
})

const TicketView = Schema.Struct({
  operatorHandle: Schema.String,
  hardwareClass: Schema.String,
  attempt: Schema.Int,
  ticket: StoredTicket,
  modelName: Schema.NullOr(Schema.String),
  state: TicketState,
  endedAt: Schema.NullOr(Time),
  receipt: Schema.NullOr(Receipt),
})

export const tickets = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const { role } = yield* CurrentOperator
  const rows = yield* rowsOf(TicketView)(sql`
    SELECT o.handle AS operator_handle, w.enrollment->>'hardwareClass' AS hardware_class, t.attempt, t.ticket, m.spec->>'name' AS model_name,
      t.state, t.ended_at, r.receipt
    FROM tickets t
    JOIN workers w ON w.id = t.worker_id
    JOIN operators o ON o.id = w.operator_id
    LEFT JOIN model_specs m ON m.digest = t.ticket->>'modelSpecDigest'
    LEFT JOIN receipts r ON r.ticket_id = t.id
    WHERE ${yield* visible}
    ORDER BY t.issued_at DESC, t.id LIMIT ${NEWEST}`)
  return rows.map(
    ({
      operatorHandle,
      hardwareClass,
      attempt,
      ticket,
      modelName,
      state,
      endedAt,
      receipt,
    }): TicketSummary => ({
      ticketId: ticket.ticketId,
      jobId: ticket.jobId,
      attempt,
      workerId: ticket.workerId,
      operatorHandle,
      hardwareClass,
      model: { digest: ticket.modelSpecDigest, name: modelName },
      executions: ticket.inputs.length * ticket.samples,
      state,
      issuedAt: ticket.issuedAt,
      endedAt: time(endedAt),
      receipt: receipt && {
        verdict: receipt.verdict,
        failedCheck: receipt.failedCheck,
        reason: role === "owner" ? receipt.reason : null,
        resultDigest: receipt.resultDigest,
        receivedAt: receipt.receivedAt,
        logIndex: receipt.logIndex,
      },
    }),
  )
})

const JobView = Schema.Struct({
  jobId: Schema.String,
  requesterReference: Schema.String,
  purpose: Purpose,
  modelSpecDigest: Schema.String,
  modelName: Schema.String,
  release: ReleaseRef,
  executions: Schema.Int,
  state: JobState,
  attempts: Schema.Int,
  attemptLimit: Schema.Int,
  queuedAt: Time,
})

/** For the owner only: the caller checks. */
export const jobs = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* rowsOf(JobView)(sql`
    SELECT j.id AS job_id, j.requester_reference, j.purpose, j.model_spec_digest,
      m.spec->>'name' AS model_name, j.release, j.state, j.attempts, j.attempt_limit, j.queued_at,
      (SELECT count(*) FROM job_items i WHERE i.job_id = j.id)::integer * j.samples AS executions
    FROM jobs j JOIN model_specs m ON m.digest = j.model_spec_digest
    ORDER BY j.queued_at DESC, j.id LIMIT ${NEWEST}`)
  const reasons = yield* reasonsFor(rows.map((r) => r.jobId))
  return rows.map(
    ({ modelSpecDigest: digest, modelName: name, queuedAt, ...job }): JobSummary => ({
      ...job,
      reason: reasons.get(job.jobId)?.text ?? null,
      model: { digest, name },
      queuedAt: queuedAt.toISOString(),
    }),
  )
})

/** For the owner only: the caller checks. A record that was corrected gives way to its correction. */
export const usage = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  /** Unknown if any term is, never smaller. */
  const total = (value: string) =>
    `CASE WHEN count(*) = count(${value}) THEN sum((${value})::double precision) END`
  const counts = (side: string) =>
    sql.literal(
      `jsonb_build_object(${Object.keys(UsageCounts.fields)
        .map((f) => `'${f}', ${total(`q->'${side}'->>'${f}'`)}`)
        .join(", ")})`,
    )
  return yield* rowsOf(UsageSummary)(sql`
    SELECT o.handle AS operator_handle, w.id AS worker_id, u.record->>'outcome' AS outcome,
      count(DISTINCT u.ticket_id)::integer AS tickets,
      coalesce(sum((q->>'executionsRequested')::integer), 0)::integer AS executions_requested,
      (${sql.literal(total("q->>'executionsCompleted'"))})::integer AS executions_completed,
      ${counts("workerCounts")} AS worker_counts, ${counts("nodeCounts")} AS node_counts
    FROM usage_records u
    JOIN workers w ON w.id = u.record->>'workerId'
    JOIN operators o ON o.id = w.operator_id
    LEFT JOIN LATERAL jsonb_array_elements(u.record->'quantities') q ON true
    WHERE (u.record->>'recordedAt')::timestamptz > ${yield* monthAgo}
      AND NOT EXISTS (SELECT 1 FROM usage_records c WHERE c.corrects = u.record_id)
    GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`)
})

type View = ConsoleEvent["view"]
const OPERATOR_VIEWS: ReadonlyArray<View> = ["enrollments", "workers", "tickets"]
const OWNER_VIEWS: ReadonlyArray<View> = [...OPERATOR_VIEWS, "jobs", "usage"]
const viewsOf = (role: Role) => (role === "owner" ? OWNER_VIEWS : OPERATOR_VIEWS)

/** Beyond this, a session's oldest stream is closed. */
const STREAMS_PER_SESSION = 10
/** Events waiting for a reader. One this far behind is closed, and catches up by reconnecting. */
const BACKLOG = 64

type Events = Queue.Queue<ConsoleEvent, Cause.Done>
interface Watcher {
  readonly operatorId: string
  readonly role: Role
  /** Oldest first. */
  readonly streams: Set<Events>
}

/** A change is `view:operator`. Nobody else's pairing concerns the owner either. */
const concerns = ({ operatorId, role }: Watcher, view: View, change: string) =>
  change === `${view}:${operatorId}` ||
  (role === "owner" && view !== "enrollments" && change.startsWith(`${view}:`))

/**
 * The open event streams, by session, and the one fiber that feeds them what Postgres announces
 * (the triggers in migration 1).
 */
export class Watchers extends Context.Service<Watchers, Map<string, Watcher>>()(
  "@schwartz/coordinator/Watchers",
) {
  static readonly layer = Layer.effect(
    Watchers,
    Effect.gen(function* () {
      const pg = yield* PgClient.PgClient
      const watchers = new Map<string, Watcher>()

      /** Null means that anything may have changed. One query says which sessions still stand. */
      const tell = Effect.fnUntraced(function* (changes: ReadonlyArray<string> | null) {
        const news = [...watchers].flatMap(([sha, watcher]) => {
          const views = viewsOf(watcher.role).filter(
            (view) => changes === null || changes.some((c) => concerns(watcher, view, c)),
          )
          return views.length === 0 ? [] : [{ sha, watcher, views }]
        })
        if (news.length === 0) return
        const live = yield* liveSessions(news.map((n) => n.sha))
        for (const { sha, watcher, views } of news)
          for (const events of watcher.streams)
            if (!live.has(sha) || !views.every((view) => Queue.offerUnsafe(events, { view })))
              Queue.endUnsafe(events)
      })

      yield* Effect.gen(function* () {
        const announced = yield* pg.listen("console")
        yield* tell(null)
        while (true) {
          const changes = yield* Queue.takeAll(announced)
          yield* tell(changes.map((c) => c.payload))
          // What comes meanwhile is told together.
          yield* Effect.sleep("250 millis")
        }
      }).pipe(
        Effect.scoped,
        Effect.tapCause((cause) => Effect.logWarning("lost the console's changes", cause)),
        Effect.retry(Schedule.spaced("1 second")),
        Effect.forkScoped,
      )
      return watchers
    }),
  )
}

/** Every view once, then each one as it changes, until the session ends (SPEC §9.2). */
export const events = Effect.gen(function* () {
  const { role, operatorId } = yield* CurrentOperator
  const watchers = yield* Watchers
  const sha = yield* sessionSha
  const open = Effect.gen(function* () {
    const events: Events = yield* Queue.dropping<ConsoleEvent, Cause.Done>(BACKLOG)
    for (const view of viewsOf(role)) Queue.offerUnsafe(events, { view })
    const watcher = watchers.get(sha) ?? { operatorId, role, streams: new Set() }
    watchers.set(sha, watcher)
    watcher.streams.add(events)
    for (const oldest of [...watcher.streams].slice(0, -STREAMS_PER_SESSION)) {
      watcher.streams.delete(oldest)
      Queue.endUnsafe(oldest)
    }
    return events
  })
  const close = (events: Events) =>
    Effect.sync(() => {
      const watcher = watchers.get(sha)
      watcher?.streams.delete(events)
      if (watcher?.streams.size === 0) watchers.delete(sha)
    })
  return Stream.unwrap(Effect.map(Effect.acquireRelease(open, close), Stream.fromQueue))
})
