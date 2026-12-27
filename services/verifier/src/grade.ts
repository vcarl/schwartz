/** Grading (SPEC §5.1, §7.2): the verifier reads stored results and writes append-only grades. */

import { ArtifactStore, keys } from "@schwartz/artifact-store"
import { decodeResult, digestBytes, LIMITS } from "@schwartz/contracts"
import { JobItemRow } from "@schwartz/db-schema"
import { score, scorerDigest } from "@schwartz/scorers"
import { Data, Effect, Schema } from "effect"
import { SqlClient } from "effect/sql"

/** One result that cannot be graded: nothing was written for it. Infrastructure errors are not this. */
export class Ungradable extends Data.TaggedError("Ungradable")<{
  readonly resultDigest: string
  readonly reason: string
}> {}

const decodeItem = Schema.decodeUnknownEffect(JobItemRow)

/**
 * Grades one accepted result that has an execution with no grade yet; false when there is none.
 * Rows are claimed with `for update skip locked`, so verifiers can run side by side. Anything that
 * is not a scorer failure (store, digest, decode, a missing item) fails the effect: the result is
 * left ungraded and the operator hears of it, rather than a wrong grade being written.
 * ponytail: "ungraded" means no grade at all; re-grading under a new scorer digest is M1 errata.
 */
export const gradeNext = (skip: ReadonlySet<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const store = yield* ArtifactStore
    return yield* Effect.gen(function* () {
      const claimed = yield* sql<{ ticketId: string; resultDigest: string; jobId: string }>`
      SELECT r.ticket_id, r.result_digest, t.job_id
      FROM receipts r JOIN tickets t ON t.id = r.ticket_id
      WHERE r.verdict = 'accepted'
        AND EXISTS (SELECT 1 FROM executions e WHERE e.ticket_id = r.ticket_id
                    AND NOT EXISTS (SELECT 1 FROM grades g WHERE g.execution_digest = e.digest))
        AND r.result_digest <> ALL (string_to_array(${[...skip].join(",")}, ','))
      ORDER BY r.log_index LIMIT 1
      FOR UPDATE OF r SKIP LOCKED`
      const [first] = claimed
      if (first === undefined) return false
      const { ticketId, resultDigest, jobId } = first

      // The store holds what intake checked; re-hash anyway, grades must follow the signed digest.
      const bad = (reason: string) => new Ungradable({ resultDigest, reason })
      const bytes = yield* store.get(keys.result(resultDigest), LIMITS.resultBytes).pipe(
        Effect.catchTags({
          ObjectNotFound: () => Effect.fail(bad("object missing")),
          ObjectTooLarge: () => Effect.fail(bad("object too large")),
        }),
      )
      if (digestBytes(bytes) !== resultDigest)
        return yield* bad("stored bytes hash to something else")
      const result = yield* decodeResult(bytes).pipe(
        Effect.mapError((e) => bad(`undecodable: ${e.message}`)),
      )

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

      for (const [i, execution] of result.executions.entries()) {
        const digest = result.executionDigests[i] as string
        const item = items.get(execution.inputDigest)
        if (!known.has(digest) || item === undefined)
          return yield* bad(`execution ${i} is not in the replay index or has no item`)
        // An execution with an error scores 0 (SPEC §7.2); never reaches a scorer.
        const graded =
          execution.error !== null
            ? { score: 0, details: `execution error: ${execution.error}` }
            : yield* score(execution.output, item.scorer)
        yield* sql`INSERT INTO grades ${sql.insert({
          executionDigest: digest,
          scorerDigest: scorerDigest(item.scorer),
          score: graded.score,
          detail:
            "failure" in graded && graded.failure
              ? `${graded.failure}: ${graded.details}`
              : graded.details,
          gradedAt: new Date(),
        })} ON CONFLICT DO NOTHING`
      }
      return true
    }).pipe(sql.withTransaction)
  })

/**
 * Grades until nothing is left that can be. A result that fails as `Ungradable` is logged to
 * stderr and left alone for `retryAfterMs` (in-memory: a restart tries everything again); infra
 * errors propagate. Returns how many results were graded and how many newly failed.
 */
export const drain = (failures: Map<string, number>, retryAfterMs: number) =>
  Effect.gen(function* () {
    let graded = 0
    let failed = 0
    while (true) {
      const now = Date.now()
      const skip = new Set(
        [...failures].filter(([, at]) => now - at < retryAfterMs).map(([d]) => d),
      )
      const outcome = yield* Effect.result(gradeNext(skip))
      if (outcome._tag === "Success") {
        if (!outcome.success) return { graded, failed }
        graded++
        continue
      }
      const e = outcome.failure
      if (!(e instanceof Ungradable)) return yield* Effect.fail(e)
      process.stderr.write(`ungradable result ${e.resultDigest}: ${e.reason}\n`)
      failures.set(e.resultDigest, Date.now())
      failed++
    }
  })
