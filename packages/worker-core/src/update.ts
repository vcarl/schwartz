/**
 * Worker updates, the part that any version of the worker can do for itself (SPEC §4.16, §5.8):
 * find out what the node offers and whether to accept it, fetch it, and put the worker's data back
 * if it does not work out. Installing it is the job of the `schwartz-worker` command, on the host.
 */

import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { Readable, Transform, type Writable } from "node:stream"
import { pipeline } from "node:stream/promises"
import {
  bundlePath,
  CommitId,
  Digest,
  PublicKey,
  Timestamp,
  UPDATE_PATH,
  Update,
  type UpdateMode,
  type UpdateState,
  updateIdOf,
  verifyObject,
} from "@schwartz/contracts"
import { Schema } from "effect"
import { remove } from "./lock.ts"

/** What the command keeps on the host, where the worker cannot write, and hands over at each start. */
export interface UpdateSettings {
  readonly mode: UpdateMode
  /** The pin. */
  readonly releaseKey: string | null
  /** The last update accepted from that key: nothing signed before it is taken. */
  readonly newest: { readonly signedAt: string; readonly id: string } | null
  /** The id of the update that was tried and undone. */
  readonly failed: string | null
  /**
   * The id of the update that the command does not install by itself, in automatic mode either: it does
   * not contain what this machine runs (SPEC §4.16), or needs a newer command (SPEC §5.8).
   */
  readonly held: string | null
  /** What this installation was made from. */
  readonly commit: string | null
}

const Newest = Schema.Struct({ signedAt: Timestamp, id: Digest })

/** Anything but exactly `automatic` means that the operator approves. */
export const updateSettings = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): UpdateSettings => {
  const read = <S extends Schema.ConstraintDecoder<unknown>>(
    name: string,
    schema: S,
    value: unknown,
  ) => {
    const decoded = Schema.decodeUnknownOption(schema)(value)
    if (decoded._tag === "None") throw new Error(`${name} is damaged`)
    return decoded.value as S["Type"]
  }
  const text = (name: string) => env[name] || null
  const newest = text("UPDATE_NEWEST")
  return {
    mode: env["UPDATE_MODE"] === "automatic" ? "automatic" : "approve",
    releaseKey: read("RELEASE_KEY", Schema.NullOr(PublicKey), text("RELEASE_KEY")),
    newest:
      newest === null
        ? null
        : read("UPDATE_NEWEST", Newest, {
            signedAt: newest.split(" ")[0],
            id: newest.split(" ")[1],
          }),
    failed: read("UPDATE_FAILED", Schema.NullOr(Digest), text("UPDATE_FAILED")),
    held: read("UPDATE_HELD", Schema.NullOr(Digest), text("UPDATE_HELD")),
    commit: read("WORKER_COMMIT", Schema.NullOr(CommitId), text("WORKER_COMMIT")),
  }
}

export type Offer =
  | {
      readonly state: "current" | "waiting" | "failed"
      readonly update: Update
      readonly id: string
    }
  /** `why` is a sentence for the operator. */
  | { readonly state: "refused" | "no-key"; readonly why: string }
  | { readonly state: "nothing" }

/** An owner's clock may be a little off; a date far ahead would shut out every later update. */
const FUTURE_MS = 24 * 3600 * 1000

/** Whether this worker may take `update` (SPEC §4.16). Everything in it is the node's word until then. */
export const judge = (update: Update, settings: UpdateSettings, now = Date.now()): Offer => {
  const { releaseKey, newest } = settings
  const refused = (why: string): Offer => ({ state: "refused", why })
  if (releaseKey === null)
    return {
      state: "no-key",
      why: "The node offers an update, but this machine has no release key to check it with. Ask the node's owner for it, by phone or message and not through the console, then run `schwartz-worker update trust <key>`.",
    }
  if (update.releaseKey !== releaseKey)
    return refused(
      "The node offers an update signed with another release key than the one this machine trusts. If the owner changed the key, they will tell you themselves; do not take a new key from the console.",
    )
  if (!verifyObject(releaseKey, update))
    return refused(
      "The node offers an update whose signature is wrong. Tell the node's owner: someone may have changed it.",
    )
  if (Date.parse(update.signedAt) > now + FUTURE_MS)
    return refused(
      `The node offers an update signed at ${update.signedAt}, which is in the future. Check this machine's clock; if it is right, tell the node's owner.`,
    )
  const id = updateIdOf(update)
  if (newest !== null && id !== newest.id && update.signedAt <= newest.signedAt)
    return refused(
      `The node offers an update signed at ${update.signedAt}, older than one this machine already accepted (${newest.signedAt}). Tell the node's owner.`,
    )
  if (update.commit === settings.commit) return { state: "current", update, id }
  return { state: id === settings.failed ? "failed" : "waiting", update, id }
}

const REQUEST_MS = 10_000
const UPDATE_BYTES = 16 * 1024

/** Throws if the node does not answer. A page that is no JSON comes from a node without updates. */
export const askForUpdate = async (
  fetch: typeof globalThis.fetch,
  coordinatorUrl: string,
  settings: UpdateSettings,
): Promise<Offer> => {
  const response = await fetch(new URL(UPDATE_PATH, coordinatorUrl), {
    signal: AbortSignal.timeout(REQUEST_MS),
  })
  if (response.status === 404) return { state: "nothing" }
  if (!response.ok) throw new Error(`the node answers HTTP ${response.status}`)
  const chunks: Array<Uint8Array> = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    size += chunk.length
    if (size > UPDATE_BYTES) return { state: "nothing" }
    chunks.push(chunk)
  }
  let json: unknown
  try {
    json = JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    return { state: "nothing" }
  }
  const update = Schema.decodeUnknownOption(Update)(json, { onExcessProperty: "error" })
  return update._tag === "None"
    ? { state: "refused", why: "The node offers an update that cannot be read. Tell its owner." }
    : judge(update.value, settings)
}

/** Writes a bundle to `sink`. Throws, after some of it was written, unless it is the one named. */
export const fetchBundle = async (
  fetch: typeof globalThis.fetch,
  coordinatorUrl: string,
  bundle: string,
  size: number,
  sink: Writable,
): Promise<void> => {
  const response = await fetch(new URL(bundlePath(bundle), coordinatorUrl), {
    signal: AbortSignal.timeout(60_000 + Math.ceil(size / 100)),
  })
  if (!response.ok || response.body === null)
    throw new Error(`the node answers HTTP ${response.status} for the update's source`)
  const hash = createHash("sha256")
  let seen = 0
  const checked = new Transform({
    transform(chunk: Uint8Array, _encoding, done) {
      seen += chunk.length
      hash.update(chunk)
      done(seen > size ? new Error("the update's source is larger than signed") : null, chunk)
    },
  })
  await pipeline(Readable.fromWeb(response.body as never), checked, sink, { end: false })
  if (seen !== size || hash.digest("hex") !== bundle)
    throw new Error("the update's source is not what the owner signed")
}

const SAVED = "before-update"
/**
 * Not copied, nor put back. Locks are held through their files. Weights may be large or on another
 * disk, and need no copy: each file is checked against the digest it is named by before every load.
 */
const stays = (name: string) =>
  name === "weights" || name.startsWith(SAVED) || /^(download-)?lock(-|$)/.test(name)

/** Nor is anything else than files, directories and links, which could make copying fail or hang. */
const isData = (path: string) => {
  const stat = lstatSync(path)
  return stat.isFile() || stat.isDirectory() || stat.isSymbolicLink()
}

const copyHome = (from: string, to: string) => {
  mkdirSync(to, { recursive: true, mode: 0o700 })
  for (const name of readdirSync(from))
    if (!stays(name))
      cpSync(join(from, name), join(to, name), {
        recursive: true,
        verbatimSymlinks: true,
        filter: isData,
        preserveTimestamps: true,
      })
}

/** To the disk, before something that relies on the copies: a power cut could leave them empty. */
const flush = () => void execFileSync("sync")

/** Keeps the worker's data as it is now, until `restoreHome` or `forgetHome` (SPEC §5.8). */
export const saveHome = (home: string): void => {
  forgetHome(home)
  copyHome(home, join(home, `${SAVED}.tmp`))
  flush()
  renameSync(join(home, `${SAVED}.tmp`), join(home, SAVED))
}

export const forgetHome = (home: string): void => {
  // In one step, so that nothing is ever put back from a copy that is half deleted.
  remove(join(home, `${SAVED}.tmp`))
  if (existsSync(join(home, SAVED))) renameSync(join(home, SAVED), join(home, `${SAVED}.tmp`))
  remove(join(home, `${SAVED}.tmp`))
}

/**
 * Puts it back, without what was added since. If it stops half way, running it again finishes it. The
 * version that was tried may have left anything here, except in the copy, which it cannot reach.
 */
export const restoreHome = (home: string): void => {
  const saved = join(home, SAVED)
  chmodSync(home, 0o700)
  if (!existsSync(saved)) return
  for (const name of readdirSync(home)) if (!stays(name)) remove(join(home, name))
  const weights = join(home, "weights")
  // A link to a directory may be the operator's own.
  if (statSync(weights, { throwIfNoEntry: false })?.isDirectory() !== true) remove(weights)
  else if (!lstatSync(weights).isSymbolicLink()) chmodSync(weights, 0o700)
  copyHome(saved, home)
  flush()
  forgetHome(home)
}

const restartPath = (home: string) => join(home, "restart")

/** Asks the running worker to end after its job, so that the command starts anew. */
export const askRestart = (home: string, mark: string): void =>
  writeFileSync(restartPath(home), mark)

/**
 * Whether that was asked after the command looked, when it knew the mark `seen`. No clock is involved,
 * and the mark is removed, so one that nobody can explain costs one restart and not a loop.
 */
export const restartAsked = (home: string, seen: string): boolean => {
  const path = restartPath(home)
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return false
  let mark: string | null = null
  try {
    mark = readFileSync(path, "utf8")
  } catch {
    // No file of ours.
  }
  if (mark === seen) return false
  rmSync(path, { recursive: true, force: true })
  return true
}

/** Whether the command would install it now, without asking. */
export const installsItself = (offer: Offer, settings: UpdateSettings): boolean =>
  settings.mode === "automatic" && offer.state === "waiting" && offer.id !== settings.held

/** For the operator's log and the console. Null when there is nothing to say. */
export const describeOffer = (offer: Offer, settings: UpdateSettings): string | null => {
  if (offer.state === "nothing" || offer.state === "current") return null
  if (!("update" in offer)) return `${offer.why} Until then this machine keeps the version it has.`
  const { commit, signedAt } = offer.update
  const what = `update ${offer.id.slice(0, 12)} (commit ${commit.slice(0, 12)}, signed ${signedAt})`
  if (offer.state === "failed")
    return `${what} was not installed on this machine. It is not tried again until the owner signs a new one, or you read it with \`schwartz-worker update show\` and approve it.`
  if (installsItself(offer, settings)) return `${what} is installed after the current job`
  return settings.mode === "automatic"
    ? `${what} does not install by itself, although this machine is in automatic mode: it goes back, comes from a fork, or needs a newer schwartz-worker command. To see which, and what it changes: schwartz-worker update show.`
    : `${what} waits for your approval. To read what it changes: schwartz-worker update show. None of it runs before you approve it. Until then this machine keeps the version it has; if the node stops accepting that version, the machine gets no work until you approve.`
}

export const reportedState = (offer: Offer): UpdateState =>
  offer.state === "nothing" ? "current" : offer.state
