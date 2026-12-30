/** One daemon at a time uses a worker home (SPEC §5.6), and one process at a time downloads into it. */
import { execFileSync } from "node:child_process"
import { chmodSync, lstatSync, rmSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Effect } from "effect"

/** Deletes it, also if it holds directories that nobody may enter. */
export const remove = (path: string): void => {
  try {
    rmSync(path, { recursive: true, force: true })
  } catch {
    execFileSync("chmod", ["-R", "u+rwX", path], { stdio: "ignore" })
    rmSync(path, { recursive: true, force: true })
  }
}

class Held extends Error {}

const take = (path: string): DatabaseSync => {
  const db = new DatabaseSync(path)
  try {
    // In memory: taking the lock must not need room, as a bad version may have filled the disk.
    db.exec("PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE")
  } catch (e) {
    db.close()
    // 5 is SQLITE_BUSY.
    throw (e as { errcode?: number }).errcode === 5 ? new Held() : e
  }
  return db
}

/**
 * Holds the home until the scope closes. The lock is SQLite's, which is the operating system's: it
 * is taken in one step and goes with the process however that ends. Nothing is ever stored.
 */
const lock = (home: string, name: string, held: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const path = join(home, name)
      const clear = () => {
        for (const end of ["", "-journal", "-wal", "-shm"]) remove(path + end)
      }
      try {
        // SQLite reads only a file that is empty, as ours always is: whatever else is here is no lock.
        const stat = lstatSync(path, { throwIfNoEntry: false })
        if (stat !== undefined && !(stat.isFile() && stat.size === 0)) clear()
        for (const end of ["-journal", "-wal", "-shm"]) remove(path + end)
        return take(path)
      } catch (e) {
        if (e instanceof Held) throw new Error(held)
        // No lock at all, so nobody holds it: what a bad version left must not stop the one before it
        // (SPEC §5.8).
        chmodSync(home, 0o700)
        clear()
        return take(path)
      }
    }),
    (db) => Effect.sync(() => db.close()),
  )

export const lockHome = (home: string) =>
  lock(home, "lock", "another worker is running with this WORKER_HOME; stop it first")
export const lockDownloads = (home: string) =>
  lock(home, "download-lock", "the worker is already downloading weights into this WORKER_HOME")
