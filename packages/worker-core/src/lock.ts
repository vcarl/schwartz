/** One daemon at a time uses a worker home (SPEC §5.6). */
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Effect } from "effect"

/**
 * Holds the home until the scope closes. The lock is SQLite's, which is the operating system's: it
 * is taken in one step and goes with the process however that ends. Nothing is ever stored.
 */
export const lockHome = (home: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const db = new DatabaseSync(join(home, "lock"))
      try {
        db.exec("BEGIN EXCLUSIVE")
      } catch (e) {
        db.close()
        // 5 is SQLITE_BUSY.
        throw (e as { errcode?: number }).errcode === 5
          ? new Error("another worker is running with this WORKER_HOME; stop it first")
          : e
      }
      return db
    }),
    (db) => Effect.sync(() => db.close()),
  )
