/** One daemon at a time uses a worker home (SPEC §5.6), and one process at a time downloads into it. */
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Effect } from "effect"

/**
 * Holds the home until the scope closes. The lock is SQLite's, which is the operating system's: it
 * is taken in one step and goes with the process however that ends. Nothing is ever stored.
 */
const lock = (home: string, name: string, held: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const db = new DatabaseSync(join(home, name))
      try {
        db.exec("BEGIN EXCLUSIVE")
      } catch (e) {
        db.close()
        // 5 is SQLITE_BUSY.
        throw (e as { errcode?: number }).errcode === 5 ? new Error(held) : e
      }
      return db
    }),
    (db) => Effect.sync(() => db.close()),
  )

export const lockHome = (home: string) =>
  lock(home, "lock", "another worker is running with this WORKER_HOME; stop it first")
export const lockDownloads = (home: string) =>
  lock(home, "download-lock", "the worker is already downloading weights into this WORKER_HOME")
