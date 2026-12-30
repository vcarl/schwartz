/** Deletes uploads that led to no result (SPEC §5.5). */
import { ArtifactStore, INCOMING, keys } from "@schwartz/artifact-store"
import { Effect, Schedule } from "effect"
import { SqlClient } from "effect/sql"
import { now } from "./node.ts"

const KEEP_MS = 7 * 24 * 3600 * 1_000

/**
 * Deletes each upload that is 7 days old at `at` and whose ticket ended without an accepted result.
 * Such a ticket never becomes live or accepted again, so nothing that starts meanwhile can need it.
 * An upload that it knows no ended ticket for, it keeps: losing a result is worse than garbage.
 * ponytail: goes through every upload each time, those of accepted results too.
 */
export const deleteOrphans = Effect.fnUntraced(function* (at: number, pageSize = 1_000) {
  const sql = yield* SqlClient.SqlClient
  const store = yield* ArtifactStore
  let after = ""
  let deleted = 0
  while (true) {
    const page = yield* store.list(INCOMING, after, pageSize)
    const last = page.at(-1)?.key ?? ""
    // Every page has to lead further. A name that is not ours could be escaped, and lead back.
    if (last <= after) break
    after = last
    // Not true of a time that could not be read, either.
    const old = page.filter((o) => o.modified <= at - KEEP_MS)
    if (old.length === 0) continue
    const orphans = yield* sql<{ digest: string }>`SELECT digest FROM tickets
      WHERE state NOT IN ('live', 'accepted')
        AND digest::text IN ${sql.in(old.map((o) => o.key.slice(INCOMING.length)))}`
    for (const { digest } of orphans) yield* store.delete(keys.incoming(digest))
    deleted += orphans.length
  }
  if (deleted > 0) yield* Effect.logInfo(`deleted ${deleted} old uploads that led to no result`)
})

/** When the coordinator starts, and every day. A failed round is logged; the next one tries again. */
export const deleteOrphansDaily = now.pipe(
  Effect.flatMap(deleteOrphans),
  Effect.catchCause((cause) => Effect.logError("deleting old uploads failed", cause)),
  Effect.repeat(Schedule.spaced("1 day")),
)
