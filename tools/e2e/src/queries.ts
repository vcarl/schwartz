/** Read-only views of the coordinator's database, for assertions and the demo. */
import { LogEntry, Receipt, Ticket, UpdateStatusRequest, UsageRecord } from "@schwartz/contracts"
import { Effect, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { type Scenario, waitFor } from "./harness.ts"

const sql = SqlClient.SqlClient

export const tickets = (s: Scenario) =>
  s
    .query(
      sql.pipe(
        Effect.flatMap(
          (q) =>
            q`SELECT ticket, state, attempt, worker_id, job_id FROM tickets ORDER BY issued_at`,
        ),
      ),
    )
    .then((rows) =>
      rows.map((r) => ({
        ticket: Schema.decodeUnknownSync(Ticket)(r["ticket"]),
        state: r["state"] as string,
        attempt: r["attempt"] as number,
        workerId: r["workerId"] as string,
      })),
    )

/** What a machine last said about its updates (SPEC §6.9). */
export const updateStatus = (s: Scenario, workerId: string) =>
  s
    .query(
      sql.pipe(Effect.flatMap((q) => q`SELECT update_status FROM workers WHERE id = ${workerId}`)),
    )
    .then((rows) =>
      Schema.decodeUnknownSync(Schema.NullOr(UpdateStatusRequest))(rows[0]?.["updateStatus"]),
    )

export const receipts = (s: Scenario) =>
  s
    .query(sql.pipe(Effect.flatMap((q) => q`SELECT receipt FROM receipts ORDER BY log_index`)))
    .then((rows) => rows.map((r) => Schema.decodeUnknownSync(Receipt)(r["receipt"])))

export const logEntries = (s: Scenario) =>
  s
    .query(sql.pipe(Effect.flatMap((q) => q`SELECT entry FROM log_entries ORDER BY index`)))
    .then((rows) => rows.map((r) => Schema.decodeUnknownSync(LogEntry)(r["entry"])))

export interface GradeView {
  readonly inputDigest: string
  readonly sample: number
  readonly score: number
}

export const grades = (s: Scenario): Promise<ReadonlyArray<GradeView>> =>
  s
    .query(
      sql.pipe(
        Effect.flatMap(
          (q) => q`
            SELECT e.input_digest, e.sample, g.score
            FROM grades g JOIN executions e ON e.digest = g.execution_digest
            ORDER BY e.input_digest, e.sample`,
        ),
      ),
    )
    .then((rows) =>
      rows.map((r) => ({
        inputDigest: r["inputDigest"] as string,
        sample: r["sample"] as number,
        score: r["score"] as number,
      })),
    )

export const executionCount = (s: Scenario) =>
  s
    .query(sql.pipe(Effect.flatMap((q) => q`SELECT count(*)::int AS n FROM executions`)))
    .then((rows) => rows[0]?.["n"] as number)

export const jobState = (s: Scenario, jobId: string) =>
  s
    .query(sql.pipe(Effect.flatMap((q) => q`SELECT state, attempts FROM jobs WHERE id = ${jobId}`)))
    .then((rows) => ({
      state: rows[0]?.["state"] as string,
      attempts: rows[0]?.["attempts"] as number,
    }))

/** `usage <jobId>` through the CLI, in attempt order. */
export const usage = async (s: Scenario, jobId: string) =>
  Schema.decodeUnknownSync(Schema.Array(UsageRecord))(await s.cli("usage", jobId)).toSorted(
    (a, b) => a.attempt - b.attempt,
  )

export const waitForGrades = (s: Scenario, count: number, seconds = 90) =>
  waitFor(
    `${count} grades`,
    async () => {
      const found = await grades(s)
      return found.length >= count && found
    },
    seconds,
  )

/** The only element; a test that expects exactly one fails here, not later. */
export const only = <A>(xs: ReadonlyArray<A>): A => {
  const [first, ...rest] = xs
  if (first === undefined || rest.length > 0) throw new Error(`expected one, got ${xs.length}`)
  return first
}

export interface GradeDetail {
  readonly key: string
  readonly sample: number
  readonly score: number
  readonly detail: string | null
}

/** Every grade with its item key and the scorer's detail, in item and sample order. */
export const gradeDetails = (s: Scenario): Promise<ReadonlyArray<GradeDetail>> =>
  s
    .query(
      sql.pipe(
        Effect.flatMap(
          (q) => q`
            SELECT i.item_key, e.sample, g.score, g.detail
            FROM grades g
            JOIN executions e ON e.digest = g.execution_digest
            JOIN tickets t ON t.id = e.ticket_id
            JOIN job_items i ON i.job_id = t.job_id AND i.input_digest = e.input_digest
            ORDER BY i.item_key, e.sample`,
        ),
      ),
    )
    .then((rows) =>
      rows.map((r) => ({
        key: r["itemKey"] as string,
        sample: r["sample"] as number,
        score: r["score"] as number,
        detail: (r["detail"] as string | null) ?? null,
      })),
    )

export const workerRows = (s: Scenario) =>
  s
    .query(sql.pipe(Effect.flatMap((q) => q`SELECT id, revoked_at FROM workers ORDER BY id`)))
    .then((rows) =>
      rows.map((r) => ({
        id: r["id"] as string,
        revokedAt: (r["revokedAt"] as Date | null) ?? null,
      })),
    )

/** Waits until the coordinator has expired the newest ticket and put its job back. */
export const waitForLeaseEnd = (s: Scenario) =>
  waitFor(
    "the lease to end",
    async () => {
      const rows = await s.query(
        sql.pipe(
          Effect.flatMap(
            (q) =>
              q`SELECT t.state = 'expired' AND j.state = 'queued' AS over
            FROM tickets t JOIN jobs j ON j.id = t.job_id ORDER BY t.issued_at DESC LIMIT 1`,
          ),
        ),
      )
      return rows[0]?.["over"] === true
    },
    120,
  )

/** Waits until the worker has been seen `times` more times: a worker that was going to take a job has by then. */
export const waitForPolls = async (s: Scenario, workerId: string, times = 2) => {
  const seen = () =>
    s
      .query(
        sql.pipe(Effect.flatMap((q) => q`SELECT last_seen_at FROM workers WHERE id = ${workerId}`)),
      )
      .then((rows) => String(rows[0]?.["lastSeenAt"]))
  let last = await seen()
  let count = 0
  await waitFor(
    `${times} more polls from ${workerId}`,
    async () => {
      const now = await seen()
      if (now !== last) {
        last = now
        count += 1
      }
      return count >= times
    },
    120,
  )
}
