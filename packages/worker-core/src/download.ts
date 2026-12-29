/** Downloading weights (SPEC §5.4): only from the sources the node names for a chosen spec, checked by digest. */
import { existsSync, mkdirSync, renameSync, rmSync, statfsSync, statSync } from "node:fs"
import { open as openFile } from "node:fs/promises"
import { dirname } from "node:path"
import { setTimeout } from "node:timers/promises"
import { digestOf, type WeightsSources } from "@schwartz/contracts"
import { Effect } from "effect"
import { withdrawalMs } from "./llamacpp.ts"
import { lockDownloads } from "./lock.ts"
import { isAddressRefused } from "./network.ts"
import {
  FREE_MARGIN_BYTES,
  hashFile,
  knownModelSpecs,
  knownSources,
  weightsPath,
} from "./weights.ts"

const MAX_REDIRECTS = 10
/** Nothing arriving for this long ends an attempt; the next one resumes. */
const STALL_MS = 60_000
const ATTEMPTS = 5
const PROGRESS_MS = 5_000
const GIB = 2 ** 30

type Source = WeightsSources[number]

/** `retry` is false when trying again soon cannot help. The message is for the operator. */
export class DownloadError extends Error {
  readonly retry: boolean
  constructor(message: string, retry: boolean) {
    super(message)
    this.retry = retry
  }
}

export interface DownloadOptions {
  readonly home: string
  readonly signal: AbortSignal
  readonly say: (text: string) => void
  /** A `Network`'s: it checks every address and follows no redirect. */
  readonly fetch: typeof globalThis.fetch
  readonly retryMs?: number
}

/** Weights files of chosen specs that are not here, each with its source, or null without one. */
export const missingWeights = (
  home: string,
  only: ReadonlySet<string> | null = null,
): ReadonlyMap<string, Source | null> => {
  const missing = new Map<string, Source | null>()
  for (const [digest, spec] of knownModelSpecs(home)) {
    if (only !== null && !only.has(digest)) continue
    for (const file of spec.weightsDigests)
      if (!existsSync(weightsPath(home, file)) && !missing.get(file))
        missing.set(file, knownSources(home, digest).find((s) => s.digest === file) ?? null)
  }
  return missing
}

/** Follows redirects itself: each hop must be HTTPS, and `fetch` checks its address. */
const open = async (
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  fetch: typeof globalThis.fetch,
): Promise<Response> => {
  let at = new URL(url)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (at.protocol !== "https:")
      throw new DownloadError(`${at.host} is not HTTPS; not downloading from it`, false)
    const { host } = at
    const response = await fetch(at, { headers, signal, redirect: "manual" }).catch((e) => {
      throw isAddressRefused(e)
        ? new DownloadError(`${host} is not on the public internet; not downloading from it`, false)
        : e
    })
    const location = response.headers.get("location")
    if (response.status < 300 || response.status > 399 || location === null) return response
    await response.body?.cancel()
    at = new URL(location, at)
  }
  throw new DownloadError("too many redirects", false)
}

const attempt = async (source: Source, options: DownloadOptions): Promise<void> => {
  const { home, signal, say } = options
  const target = weightsPath(home, source.digest)
  const part = `${target}.part`
  const name = source.digest.slice(0, 12)
  let have = existsSync(part) ? statSync(part).size : 0
  const resumed = have > 0
  if (have > source.size) {
    rmSync(part)
    have = 0
  }
  if (have < source.size) {
    const { bavail, bsize } = statfsSync(dirname(target))
    const needed = source.size - have + FREE_MARGIN_BYTES
    if (bavail * bsize < needed)
      throw new DownloadError(
        `not enough disk space: ${(needed / GIB).toFixed(1)} GiB needed, ${((bavail * bsize) / GIB).toFixed(1)} GiB free`,
        false,
      )

    const stalled = new AbortController()
    const timer = globalThis.setTimeout(() => stalled.abort(), STALL_MS)
    try {
      const response = await open(
        source.url,
        { "accept-encoding": "identity", ...(have > 0 ? { range: `bytes=${have}-` } : {}) },
        AbortSignal.any([signal, stalled.signal]),
        options.fetch,
      )
      if (response.status !== 200 && response.status !== 206) {
        await response.body?.cancel()
        const { status } = response
        throw new DownloadError(
          status === 401 || status === 403 || status === 404
            ? `the source refused with HTTP ${status}; tell the node's owner`
            : `the source answered HTTP ${status}`,
          status === 408 || status === 429 || status >= 500,
        )
      }
      if (
        response.status === 206 &&
        response.headers.get("content-range") !== `bytes ${have}-${source.size - 1}/${source.size}`
      ) {
        await response.body?.cancel()
        rmSync(part, { force: true })
        throw new DownloadError("the source's file is not the size the model names", true)
      }
      // A source that ignores ranges sends all of it again.
      if (response.status === 200) have = 0
      const file = await openFile(part, have > 0 ? "a" : "w", 0o600)
      try {
        const began = Date.now()
        const from = have
        let shown = began
        for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
          timer.refresh()
          have += chunk.length
          if (have > source.size) {
            rmSync(part, { force: true })
            throw new DownloadError("the source sent more than the size the model names", false)
          }
          await file.appendFile(chunk)
          if (Date.now() - shown >= PROGRESS_MS) {
            shown = Date.now()
            const rate = (have - from) / ((shown - began) / 1000)
            say(
              `weights ${name}: ${(have / GIB).toFixed(1)} of ${(source.size / GIB).toFixed(1)} GiB, ${(rate / 2 ** 20).toFixed(0)} MiB/s, ${Math.ceil((source.size - have) / rate / 60)} min left`,
            )
          }
        }
      } finally {
        // What arrived is kept for the next attempt.
        await file.close()
      }
    } finally {
      clearTimeout(timer)
    }
    if (have < source.size) throw new DownloadError("the connection closed early", true)
  }
  if ((await hashFile(part, signal)) !== source.digest) {
    rmSync(part, { force: true })
    // What an interrupted try left may be at fault: once more from the start.
    throw new DownloadError("the file does not match its digest; tell the node's owner", resumed)
  }
  renameSync(part, target)
  say(`weights ${name}: done`)
}

/** Downloads one file, resuming what an earlier try left. Rejects with a `DownloadError`. */
export const downloadWeights = async (source: Source, options: DownloadOptions): Promise<void> => {
  mkdirSync(dirname(weightsPath(options.home, source.digest)), { recursive: true, mode: 0o700 })
  options.say(
    `weights ${source.digest.slice(0, 12)}: downloading ${(source.size / GIB).toFixed(1)} GiB from ${new URL(source.url).host}`,
  )
  const partSize = () => {
    const part = `${weightsPath(options.home, source.digest)}.part`
    return existsSync(part) ? statSync(part).size : 0
  }
  for (let tries = 1; ; tries++) {
    const before = partSize()
    try {
      return await attempt(source, options)
    } catch (e) {
      options.signal.throwIfAborted()
      const failure =
        e instanceof DownloadError ? e : new DownloadError("the connection failed", true)
      // A slow, shaky line gets as many attempts as it takes, while each brings something.
      if (partSize() > before + 2 ** 20) tries = 1
      if (!failure.retry || tries >= ATTEMPTS) throw failure
      options.say(`${failure.message}; trying again`)
      // Ends at once when aborted: a ticket or a stop is waiting for us.
      await setTimeout((options.retryMs ?? 2_000) * 2 ** tries, undefined, {
        signal: options.signal,
      })
    }
  }
}

/**
 * Downloads each file in turn, holding the home's download lock, so that the daemon and a
 * `weights pull` never download at once. Fails with the first `DownloadError`. Interrupting it
 * waits until the partial file is closed.
 */
export const pullWeights = (
  sources: Iterable<Source>,
  options: Omit<DownloadOptions, "signal">,
): Effect.Effect<void, DownloadError> =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* lockDownloads(options.home)
      for (const source of sources)
        yield* Effect.callback<void, DownloadError>((resume) => {
          const stop = new AbortController()
          const done = downloadWeights(source, { ...options, signal: stop.signal }).then(
            () => resume(Effect.void),
            (e) =>
              resume(
                Effect.fail(e instanceof DownloadError ? e : new DownloadError(String(e), true)),
              ),
          )
          return Effect.promise(() => {
            stop.abort()
            return done
          })
        })
    }),
  )

/**
 * Keeps downloading what chosen specs of this runtime family miss, forever. A source that
 * failed is left alone for 10 minutes, then longer each time; a corrected one is tried at once.
 */
export const keepWeights = (
  options: Omit<DownloadOptions, "signal"> & { readonly runtimeFamily: string },
): Effect.Effect<never> => {
  const failed = new Map<string, { readonly times: number; readonly until: number }>()
  return Effect.gen(function* () {
    const usable = [...knownModelSpecs(options.home)]
      .filter(([, spec]) => spec.runtimeFamily === options.runtimeFamily)
      .map(([digest]) => digest)
    for (const source of missingWeights(options.home, new Set(usable)).values()) {
      if (source === null) continue
      const key = digestOf(source)
      if (Date.now() < (failed.get(key)?.until ?? 0)) continue
      yield* pullWeights([source], options).pipe(
        Effect.catch((e) =>
          Effect.suspend(() => {
            const times = (failed.get(key)?.times ?? 0) + 1
            failed.set(key, { times, until: Date.now() + withdrawalMs(times) })
            return Effect.logWarning(
              `weights ${source.digest.slice(0, 12)}: ${e.message}; next try in ${withdrawalMs(times) / 60_000} min`,
            )
          }),
        ),
        // Someone else is downloading.
        Effect.catchDefect((e) => Effect.logWarning(String(e))),
      )
    }
    yield* Effect.sleep(30_000)
  }).pipe(Effect.forever)
}
