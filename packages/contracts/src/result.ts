/** Result bodies and envelopes (SPEC §6.2). */
import { createHash } from "node:crypto"
import { Effect, Schema } from "effect"
import {
  canonicalJson,
  DecodeError,
  decodeCanonical,
  digestBytes,
  pauseAfter,
} from "./canonical.ts"
import { HardwareProfile } from "./enrollment.ts"
import {
  Count,
  Digest,
  DigestList,
  KeyId,
  LIMITS,
  ListOf,
  NonNegative,
  PositiveInt,
  Seed,
  Signature,
  Text,
  Timestamp,
  Uuid,
  WorkerId,
  Workload,
} from "./primitives.ts"
import { RuntimeRef } from "./ticket.ts"

export const ResultHeader = Schema.Struct({
  ticketDigest: Digest,
  jobId: Uuid,
  workload: Workload,
  modelSpecDigest: Digest,
  workerId: WorkerId,
  hardwareId: Digest,
  hardwareProfile: HardwareProfile,
  runtime: RuntimeRef,
  weightsDigests: DigestList(64),
  chatTemplateDigest: Digest,
  startedAt: Timestamp,
  finishedAt: Timestamp,
  workerBuild: Digest,
})
export type ResultHeader = typeof ResultHeader.Type

/** Whatever the model wrote, control characters included. Bounded, otherwise untouched. */
const Output = Schema.String.check(Schema.isMaxLength(LIMITS.output))

const ReportedTokens = Schema.NullOr(Count.check(Schema.isLessThanOrEqualTo(LIMITS.reportedTokens)))
const Milliseconds = NonNegative.check(Schema.isLessThanOrEqualTo(LIMITS.durationMs))
const Speed = Schema.NullOr(NonNegative.check(Schema.isLessThanOrEqualTo(LIMITS.tokensPerSecond)))

/** Parallel arrays: position `i` of each describes generated token `i` (SPEC §4.9). */
const Tokens = Schema.Struct({
  ids: ListOf(Count, LIMITS.tokens),
  logprobs: ListOf(Schema.Finite, LIMITS.tokens),
  /** Up to five `[token id, logprob]` alternatives per position. */
  top: ListOf(ListOf(Schema.Tuple([Count, Schema.Finite]), 5), LIMITS.tokens),
}).check(
  Schema.makeFilter(
    (t) =>
      (t.logprobs.length === t.ids.length && t.top.length === t.ids.length) ||
      "Expected one logprob and one top list per token",
  ),
)

export const Execution = Schema.Struct({
  inputDigest: Digest,
  sample: Count,
  seed: Seed,
  requestDigest: Digest,
  output: Output,
  reasoning: Schema.NullOr(Output),
  /** Before the reasoning was split off. */
  rawOutput: Output,
  /** Set exactly when `finishReason` is `error`. */
  error: Schema.NullOr(Text(4_096)),
  /** `length` means it stopped at the token limit. */
  finishReason: Schema.Literals(["stop", "length", "error"]),
  tokens: Tokens,
  /** The runtime's own counts; null where it reported none. */
  usage: Schema.Struct({
    promptTokens: ReportedTokens,
    cachedPromptTokens: ReportedTokens,
    completionTokens: ReportedTokens,
    reasoningTokens: ReportedTokens,
  }).check(
    Schema.makeFilter(
      (u) =>
        ((u.cachedPromptTokens ?? 0) <= (u.promptTokens ?? Number.POSITIVE_INFINITY) &&
          (u.reasoningTokens ?? 0) <= (u.completionTokens ?? Number.POSITIVE_INFINITY)) ||
        "Expected cached within prompt and reasoning within completion",
    ),
  ),
  /** Null where a failed or one-token execution gives nothing to measure. */
  timing: Schema.Struct({
    timeToFirstTokenMs: Schema.NullOr(Milliseconds),
    prefillTokensPerSecond: Speed,
    decodeTokensPerSecond: Speed,
    wallTimeMs: Milliseconds,
  }),
  peakMemoryBytes: Schema.NullOr(Count.check(Schema.isLessThanOrEqualTo(LIMITS.memoryBytes))),
}).check(
  Schema.makeFilter(
    (e) =>
      (e.finishReason === "error") === (e.error !== null) ||
      "Expected an error exactly when the finish reason is error",
  ),
)
export type Execution = typeof Execution.Type

export interface ResultBody {
  readonly header: ResultHeader
  readonly executions: ReadonlyArray<Execution>
}

export interface DecodedResult extends ResultBody {
  /** Digest of the whole body: the `resultDigest`. */
  readonly digest: string
  /** Digest of each execution's canonical line, in order: the replay index key (SPEC §4.6). */
  readonly executionDigests: ReadonlyArray<string>
}

/**
 * One canonical line for the header, then one per execution, each ending in a newline.
 * Does not validate: a worker runs `decodeResult` on its own bytes before it uploads them.
 */
export const encodeResult = (
  body: ResultBody,
): { readonly bytes: Uint8Array; readonly digest: string } => {
  const bytes = Buffer.concat(
    [body.header, ...body.executions].map((line) => Buffer.from(`${canonicalJson(line)}\n`)),
  )
  return { bytes, digest: digestBytes(bytes) }
}

/** What a ticket lets its result hold: inputs times samples, and the model spec's `maxTokens`. */
export interface ResultBounds {
  readonly executions: number
  readonly maxTokens: number
}

/** The header, or everything in an execution that does not grow with its tokens. */
const FIXED_BYTES = 64 * 1024
/** One token's id, logprob, five alternatives, and its text in two of the output fields. */
const BYTES_PER_TOKEN = 512
/** JSON values, or object keys, in a header or in an execution without tokens. */
const FIXED_VALUES = 256
/** One token's id, logprob, and list of five pairs, counted as `countsIn` counts them. */
const VALUES_PER_TOKEN = 20

/** The longest line one execution can need. */
const lineBytesLimit = (maxTokens: number) => FIXED_BYTES + maxTokens * BYTES_PER_TOKEN

/** The largest body a ticket can need. */
export const resultBytesLimit = ({ executions, maxTokens }: ResultBounds): number =>
  Math.min(LIMITS.resultBytes, FIXED_BYTES + executions * lineBytesLimit(maxTokens))

/**
 * Outside strings: commas and opening brackets, no fewer than the values `JSON.parse` would make,
 * less one; and colons, one per object key. Megabytes of `[],[],` cost gigabytes once parsed, and
 * an object with a million keys costs seconds, so this comes first.
 */
const countsIn = (line: Uint8Array): { readonly values: number; readonly keys: number } => {
  let values = 0
  let keys = 0
  let inString = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === 0x22) inString = !inString
    else if (inString) {
      if (c === 0x5c) i++
    } else if (c === 0x2c || c === 0x5b || c === 0x7b) values++
    else if (c === 0x3a) keys++
  }
  return { values, keys }
}

const decodeHeader = decodeCanonical(ResultHeader, FIXED_BYTES)
const decodeExecution = decodeCanonical(Execution, LIMITS.resultBytes)

/** For a reader without the ticket: what any ticket could allow. */
export const ANY_TICKET: ResultBounds = { executions: LIMITS.executions, maxTokens: LIMITS.tokens }

/** One decoded line. `digest` is the replay index and grade key (SPEC §4.6). */
export interface ReadExecution {
  readonly execution: Execution
  readonly digest: string
  readonly index: number
}

/**
 * Strict decode of an uploaded body, one line at a time: `each` gets every execution in order, and
 * nothing here keeps it. A caller that keeps only what it needs holds one execution in memory,
 * whatever the body's size. `each` runs before the rest of the body has been checked, so what it
 * learns counts only once this succeeds.
 *
 * Stops at the first line past `bounds`, and lets other fibers run between and within lines, so
 * one hostile body can neither fill memory nor hold up a server.
 */
export const readResult = Effect.fnUntraced(function* <E = never, R = never>(
  bytes: Uint8Array,
  bounds: ResultBounds,
  each: (read: ReadExecution) => Effect.Effect<void, E, R>,
): Effect.fn.Return<
  { readonly header: ResultHeader; readonly digest: string; readonly executionCount: number },
  DecodeError | E,
  R
> {
  const maxBytes = resultBytesLimit(bounds)
  if (bytes.length > maxBytes)
    return yield* new DecodeError({ message: `larger than ${maxBytes} bytes` })
  const hash = createHash("sha256")
  let header: ResultHeader | undefined
  let index = 0
  let start = 0
  while (start < bytes.length) {
    const end = bytes.indexOf(0x0a, start)
    if (end === -1) return yield* new DecodeError({ message: "last line has no newline" })
    if (index === bounds.executions)
      return yield* new DecodeError({ message: `more than ${bounds.executions} executions` })
    const line = bytes.subarray(start, end)
    const at = header === undefined ? "header" : `execution ${index}`
    const fail = (message: string) => new DecodeError({ message: `${at}: ${message}` })
    const maxTokens = header === undefined ? 0 : bounds.maxTokens
    if (line.length > lineBytesLimit(maxTokens)) return yield* fail("line too long")
    let began = performance.now()
    const { values, keys } = countsIn(line)
    if (values > FIXED_VALUES + maxTokens * VALUES_PER_TOKEN || keys > FIXED_VALUES)
      return yield* fail("too many values")
    hash.update(bytes.subarray(start, end + 1))
    yield* pauseAfter(began)
    const located = Effect.mapError((e: DecodeError) => fail(e.message))
    if (header === undefined) header = yield* located(decodeHeader(line))
    else {
      const execution = yield* located(decodeExecution(line))
      if (execution.tokens.ids.length > maxTokens)
        return yield* fail(`more than ${maxTokens} tokens`)
      began = performance.now()
      const digest = digestBytes(line)
      yield* pauseAfter(began)
      yield* each({ execution, digest, index })
      index++
    }
    start = end + 1
    yield* Effect.yieldNow
  }
  if (header === undefined) return yield* new DecodeError({ message: "empty body" })
  return { header, digest: hash.digest("hex"), executionCount: index }
})

/** `readResult` for a caller that wants the whole result, and can hold it. */
export const decodeResult = Effect.fnUntraced(function* (
  bytes: Uint8Array,
  bounds: ResultBounds = ANY_TICKET,
): Effect.fn.Return<DecodedResult, DecodeError> {
  const executions: Array<Execution> = []
  const executionDigests: Array<string> = []
  const { header, digest } = yield* readResult(bytes, bounds, (read) =>
    Effect.sync(() => {
      executions.push(read.execution)
      executionDigests.push(read.digest)
    }),
  )
  return { header, executions, digest, executionDigests }
})

/** Sent to finalize, signed by the machine key. */
export const Envelope = Schema.Struct({
  kind: Schema.Literal("result"),
  ticketDigest: Digest,
  resultDigest: Digest,
  executionCount: PositiveInt.check(Schema.isLessThanOrEqualTo(LIMITS.executions)),
  machineKeyId: KeyId,
  signedAt: Timestamp,
  signature: Signature,
})
export type Envelope = typeof Envelope.Type
