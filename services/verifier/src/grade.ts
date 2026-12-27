/** Grading (SPEC §5.1, §7.2): the verifier reads stored results and writes append-only grades. */

import { ArtifactStore, keys } from "@schwartz/artifact-store"
import {
  ANY_TICKET,
  digestBytes,
  LIMITS,
  type ReadExecution,
  readResult,
} from "@schwartz/contracts"
import { JobItemRow } from "@schwartz/db-schema"
import { SandboxUnavailable, score, scorerDigest, type TryStore } from "@schwartz/scorers"
import { Data, Effect, Schema } from "effect"
import { SqlClient } from "effect/sql"

/** One result that cannot be graded: nothing was written for it. Infrastructure errors are not this. */
export class Ungradable extends Data.TaggedError("Ungradable")<{
  readonly resultDigest: string
  readonly reason: string
}> {}

/**
 * The container runtime is out: this result waits for a later pass while the others go on. Not a
 * failure of the result (SPEC §5.2 boundary 3).
 */
export class Outage extends Data.TaggedError("Outage")<{
  readonly resultDigest: string
  readonly reason: string
}> {}

/** Containers started at once for one result. */
const CONCURRENCY = 4

/** Slice of grading one result may take before it yields to the others (SPEC §7.2). */
export const SLICE_MS = 60_000

class Slice extends Data.TaggedError("Slice")<object> {}

const decodeItem = Schema.decodeUnknownEffect(JobItemRow)

/** Control characters (NUL included, which Postgres refuses) become `\\xNN`; the rest is cut short. */
export const safeDetail = (text: string): string => {
  const escaped = text
    .toWellFormed()
    // biome-ignore lint/suspicious/noControlCharactersInRegex: escaping them is the point
    .replace(/[\u0000-\u001f\u007f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`)
  return escaped.length > 1_000 ? `${escaped.slice(0, 1_000)}...` : escaped
}

/** Errors that one result's data can cause; anything else from the database is an outage. */
const causedByData = (e: { readonly reason?: { readonly _tag: string } }) =>
  e.reason?._tag === "ConstraintError" || e.reason?._tag === "UnknownError"

/**
 * Grades one accepted result that has an execution with no grade yet; false when there is none.
 * The store read and the scoring run with no transaction and no lock; only the grade inserts are
 * transactional, and `ON CONFLICT DO NOTHING` makes a concurrent verifier's repeat harmless
 * (SPEC §5.1). Whatever one result's data can break is `Ungradable`, so it never blocks others.
 * ponytail: "ungraded" means no grade at all; re-grading under a new scorer digest is M1 errata.
 */
export const gradeNext = (
  skip: ReadonlySet<string>,
  worked: Map<string, number> = new Map(),
  sliceMs: number = SLICE_MS,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const store = yield* ArtifactStore
    const unavailable = (e: { readonly message: string }) =>
      new SandboxUnavailable({ reason: `tries: ${e.message}` })
    const tries: TryStore = {
      get: (key) =>
        sql<{ tries: number }>`SELECT tries FROM scorer_tries WHERE key = ${key}`.pipe(
          Effect.map((rows) => rows[0]?.tries ?? 0),
          Effect.mapError(unavailable),
        ),
      set: (key, n) =>
        sql`INSERT INTO scorer_tries ${sql.insert({ key, tries: n })}
          ON CONFLICT (key) DO UPDATE SET tries = EXCLUDED.tries`.pipe(
          Effect.asVoid,
          Effect.mapError(unavailable),
        ),
      clear: (key) =>
        sql`DELETE FROM scorer_tries WHERE key = ${key}`.pipe(
          Effect.asVoid,
          Effect.mapError(unavailable),
        ),
    }
    const claimed = yield* sql<{ ticketId: string; resultDigest: string; jobId: string }>`
      SELECT r.ticket_id, r.result_digest, t.job_id
      FROM receipts r JOIN tickets t ON t.id = r.ticket_id
      WHERE r.verdict = 'accepted'
        AND EXISTS (SELECT 1 FROM executions e WHERE e.ticket_id = r.ticket_id
                    AND NOT EXISTS (SELECT 1 FROM grades g WHERE g.execution_digest = e.digest))
        AND r.result_digest <> ALL (string_to_array(${[...skip].join(",")}, ','))
      ORDER BY array_position(string_to_array(${[...worked.keys()].join(",")}, ','), r.result_digest) NULLS FIRST,
        r.log_index
      LIMIT 1`
    const [first] = claimed
    if (first === undefined) return undefined
    const { ticketId, resultDigest, jobId } = first
    const bad = (reason: string) => new Ungradable({ resultDigest, reason })

    // The store holds what intake checked; re-hash anyway, grades must follow the signed digest.
    const bytes = yield* store.get(keys.result(resultDigest), LIMITS.resultBytes).pipe(
      Effect.catchTags({
        ObjectNotFound: () => Effect.fail(bad("object missing")),
        ObjectTooLarge: () => Effect.fail(bad("object too large")),
      }),
    )
    if (digestBytes(bytes) !== resultDigest)
      return yield* bad("stored bytes hash to something else")
    const items = new Map<string, JobItemRow>()
    for (const row of yield* sql`SELECT * FROM job_items WHERE job_id = ${jobId}`) {
      const item = yield* decodeItem(row).pipe(Effect.mapError(() => bad("unreadable job item")))
      items.set(item.inputDigest, item)
    }
    const known = new Set(
      (yield* sql<{
        digest: string
      }>`SELECT digest FROM executions WHERE ticket_id = ${ticketId}`).map((e) => e.digest),
    )

    // Executions graded earlier (a pass cut short by an outage) are not run again.
    const graded = new Set(
      (yield* sql<{ executionDigest: string }>`
        SELECT g.execution_digest FROM grades g JOIN executions e ON e.digest = g.execution_digest
        WHERE e.ticket_id = ${ticketId}`).map((g) => g.executionDigest),
    )

    // Each grade is committed as it is made, so a long or interrupted result keeps its progress.
    const grade = Effect.fnUntraced(function* ({ execution, digest, index }: ReadExecution) {
      const item = items.get(execution.inputDigest)
      if (!known.has(digest) || item === undefined)
        return yield* bad(`execution ${index} is not in the replay index or has no item`)
      // An execution with an error scores 0 (SPEC §7.2); never reaches a scorer.
      const result =
        execution.error !== null
          ? { score: 0, details: `execution error: ${execution.error}` }
          : yield* score(execution.output, item.scorer, tries).pipe(
              Effect.catchTag("SandboxUnavailable", (e) =>
                Effect.fail(new Outage({ resultDigest, reason: e.reason })),
              ),
            )
      yield* sql`INSERT INTO grades ${sql.insert({
        executionDigest: digest,
        scorerDigest: scorerDigest(item.scorer),
        score: result.score,
        detail: safeDetail(
          "failure" in result && result.failure
            ? `${result.failure}: ${result.details}`
            : result.details,
        ),
        gradedAt: new Date(),
      })} ON CONFLICT DO NOTHING`.pipe(
        Effect.catchIf(causedByData, (e) => Effect.fail(bad(`grades refused: ${e.message}`))),
      )
    })
    // One batch in memory at a time: a result can be too large to decode whole.
    let batch: Array<ReadExecution> = []
    const flush = Effect.suspend(() => {
      const run = batch
      batch = []
      return Effect.forEach(run, grade, { concurrency: CONCURRENCY, discard: true })
    })
    // After `sliceMs` this result yields: what is graded is kept, and the rest waits its turn,
    // behind every result that has waited longer (the oldest `worked` entry goes first).
    // Re-reading what is graded already costs nothing: the deadline is checked only once a batch
    // of new work has been done, so a huge result still moves forward on a slow host.
    const deadline = Date.now() + sliceMs
    const finished = yield* readResult(bytes, ANY_TICKET, (read) =>
      Effect.suspend(() => {
        if (graded.has(read.digest)) return Effect.void
        batch.push(read)
        return batch.length >= CONCURRENCY
          ? flush.pipe(
              Effect.flatMap(() =>
                Date.now() > deadline ? Effect.fail(new Slice()) : Effect.void,
              ),
            )
          : Effect.void
      }),
    ).pipe(
      Effect.flatMap(() => flush),
      Effect.as(true),
      Effect.catchTag("Slice", () => Effect.succeed(false)),
      Effect.catchTag("DecodeError", (e) => Effect.fail(bad(`undecodable: ${e.message}`))),
    )
    worked.delete(resultDigest)
    if (!finished) worked.set(resultDigest, Date.now()) // to the back of the line
    return { resultDigest, finished }
  })

/**
 * Grades until nothing is left that can be. A result that fails as `Ungradable` is logged to
 * stderr and left alone for `retryAfterMs` (in-memory: a restart tries everything again); infra
 * errors propagate. Returns how many results were graded and how many newly failed.
 */
export const drain = (
  failures: Map<string, number>,
  retryAfterMs: number,
  sliceMs: number = SLICE_MS,
  worked: Map<string, number> = new Map(),
) =>
  Effect.gen(function* () {
    let graded = 0
    let failed = 0
    while (true) {
      const now = Date.now()
      const skip = new Set(
        [...failures].filter(([, at]) => now - at < retryAfterMs).map(([d]) => d),
      )
      const outcome = yield* Effect.result(gradeNext(skip, worked, sliceMs))
      if (outcome._tag === "Success") {
        const next = outcome.success
        if (next === undefined) return { graded, failed }
        if (next.finished) graded++
        continue
      }
      const e = outcome.failure
      if (!(e instanceof Ungradable) && !(e instanceof Outage)) return yield* Effect.fail(e)
      process.stderr.write(
        `${e instanceof Outage ? "sandbox outage, set aside" : "ungradable"} result ${e.resultDigest}: ${e.reason}\n`,
      )
      // An outage also counts as failed: the result is not fully graded, and `--once` says so.
      failures.set(e.resultDigest, Date.now())
      worked.delete(e.resultDigest)
      failed++
    }
  })
