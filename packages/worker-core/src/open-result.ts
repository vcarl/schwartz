/**
 * The open result file (SPEC §5.6 resume): `WORKER_HOME/open/<ticketDigest>`.
 *
 * While a ticket runs it holds `{"startedAt": ...}`, then one canonical line per execution, each
 * flushed before the next starts. Sealing replaces it, in one rename, with the sealed bytes, so
 * after a crash the same bytes are uploaded again.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import {
  canonicalJson,
  decodeCanonical,
  decodeResult,
  Execution,
  LIMITS,
  type ResultBounds,
  Timestamp,
} from "@schwartz/contracts"
import { Effect, Schema } from "effect"

const directory = (home: string) => join(home, "open")
export const openPath = (home: string, ticketDigest: string) => join(directory(home), ticketDigest)

/** Removes every open result but `keep`: their tickets are no longer live. */
export const discardOthers = (home: string, keep: string | null): void => {
  if (!existsSync(directory(home))) return
  for (const name of readdirSync(directory(home)))
    if (name !== keep) rmSync(join(directory(home), name), { force: true })
}

const write = (path: string, data: string | Uint8Array, flag: "w" | "a") =>
  writeFileSync(path, data, { flag, mode: 0o600, flush: true })

const lineOf = (value: unknown) => `${canonicalJson(value)}\n`

/** The bytes of an earlier run that sealed its result and died before its receipt. */
export const readSealed = Effect.fnUntraced(function* (
  path: string,
  ticketDigest: string,
  bounds: ResultBounds,
) {
  if (!existsSync(path)) return null
  const bytes = readFileSync(path)
  const decoded = yield* Effect.option(decodeResult(bytes, bounds))
  return decoded._tag === "Some" &&
    decoded.value.header.ticketDigest === ticketDigest &&
    decoded.value.executions.length === bounds.executions
    ? { bytes: new Uint8Array(bytes), digest: decoded.value.digest }
    : null
})

export const writeSealed = (path: string, bytes: Uint8Array): void => {
  write(`${path}.sealed`, bytes, "w")
  renameSync(`${path}.sealed`, path)
}

const decodeStart = decodeCanonical(Schema.Struct({ startedAt: Timestamp }), 1_024)
const decodeExecution = decodeCanonical(Execution, LIMITS.resultBytes)

export interface OpenResult {
  readonly startedAt: string
  /** The complete executions of an earlier run, in order. */
  readonly executions: ReadonlyArray<Execution>
  /** Flushes one more to disk and returns the file's size. */
  readonly append: (execution: Execution) => number
}

/**
 * Opens the file, creating it for a new ticket. Keeps the longest prefix of whole lines that
 * `fits` accepts at their positions, and cuts the rest: a line torn by the crash, or a file that
 * is not what this ticket needs.
 */
export const openResult = Effect.fnUntraced(function* (
  home: string,
  ticketDigest: string,
  fits: (execution: Execution, index: number) => boolean,
): Effect.fn.Return<OpenResult> {
  mkdirSync(directory(home), { recursive: true, mode: 0o700 })
  const path = openPath(home, ticketDigest)
  const bytes = existsSync(path) ? readFileSync(path) : Buffer.alloc(0)
  const executions: Array<Execution> = []
  let startedAt: string | undefined
  let size = 0
  while (size < bytes.length) {
    const end = bytes.indexOf(0x0a, size)
    if (end === -1) break
    const line = bytes.subarray(size, end)
    if (startedAt === undefined) {
      const start = yield* Effect.option(decodeStart(line))
      if (start._tag === "None") break
      startedAt = start.value.startedAt
    } else {
      const execution = yield* Effect.option(decodeExecution(line))
      if (execution._tag === "None" || !fits(execution.value, executions.length)) break
      executions.push(execution.value)
    }
    size = end + 1
  }
  if (startedAt === undefined) {
    startedAt = new Date().toISOString()
    const line = lineOf({ startedAt })
    write(path, line, "w")
    size = line.length
  } else if (size < bytes.length) truncateSync(path, size)
  return {
    startedAt,
    executions,
    append: (execution) => {
      const line = Buffer.from(lineOf(execution))
      write(path, line, "a")
      size += line.length
      return size
    },
  }
})
