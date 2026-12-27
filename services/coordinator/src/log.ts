/** Appends to the transparency log (SPEC §6.6). */
import { type LogEvent, nextLogEntry } from "@schwartz/contracts"
import { LogEntryRow } from "@schwartz/db-schema"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { CoordinatorKey, iso, now, OwnerError } from "./node.ts"
import { rowsOf } from "./sql.ts"

/**
 * Makes the caller's transaction the only one that can append, until it ends, and returns the last
 * entry. Take it after the worker and ticket locks, so that no two transactions wait for each other.
 */
export const lockLog = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`LOCK TABLE log_entries IN EXCLUSIVE MODE`
  const [last] = yield* rowsOf(LogEntryRow)(
    sql`SELECT * FROM log_entries ORDER BY index DESC LIMIT 1`,
  )
  return last
})

/** Call inside a transaction. */
export const appendLog = Effect.fnUntraced(function* (event: LogEvent) {
  const sql = yield* SqlClient.SqlClient
  const last = yield* lockLog
  if (last === undefined && event.type !== "coordinator-key")
    return yield* new OwnerError({ message: "the log is empty: run `migrate` first" })
  const entry = nextLogEntry(last ?? null, event, iso(yield* now))
  yield* sql`INSERT INTO log_entries ${sql.insert({ entry: JSON.stringify(entry) })}`
})

/** Fails unless entry 0 names the key this process signs with (SPEC §5.5). */
export const requireLoggedKey = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const { keyId } = yield* CoordinatorKey
  const [first] = yield* rowsOf(LogEntryRow)(sql`SELECT * FROM log_entries WHERE index = 0`)
  if (first?.entry.type !== "coordinator-key" || first.entry.payload.keyId !== keyId)
    return yield* new OwnerError({
      message: "log entry 0 does not name this coordinator key: run `migrate`, or fix the key file",
    })
})

/** Makes this node's key the first log entry, unless the log has begun. */
export const logCoordinatorKey = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const { publicKey, keyId } = yield* CoordinatorKey
  yield* sql.withTransaction(
    Effect.gen(function* () {
      if ((yield* lockLog) === undefined)
        yield* appendLog({ type: "coordinator-key", payload: { publicKey, keyId } })
    }),
  )
  yield* requireLoggedKey
})
