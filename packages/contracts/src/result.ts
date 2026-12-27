/** Result bodies and envelopes (SPEC §6.2). */
import { Effect, Schema } from "effect"
import { canonicalJson, DecodeError, decodeCanonical, digestBytes } from "./canonical.ts"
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
/** JSON values in a header, or in an execution without tokens. */
const FIXED_VALUES = 256
/** One token's id, logprob, and list of five pairs, counted as `valuesIn` counts them. */
const VALUES_PER_TOKEN = 20

/** The largest body a ticket can need. */
export const resultBytesLimit = ({ executions, maxTokens }: ResultBounds): number =>
  Math.min(
    LIMITS.resultBytes,
    FIXED_BYTES + executions * (FIXED_BYTES + maxTokens * BYTES_PER_TOKEN),
  )

/**
 * Commas and opening brackets outside strings: no fewer than the values `JSON.parse` would make,
 * less one. Megabytes of `[],[],` cost gigabytes once parsed, so this comes first.
 */
const valuesIn = (line: Uint8Array): number => {
  let values = 0
  let inString = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === 0x22) inString = !inString
    else if (inString) {
      if (c === 0x5c) i++
    } else if (c === 0x2c || c === 0x5b || c === 0x7b) values++
  }
  return values
}

/**
 * Real time, not Effect's clock, for the event loop to serve others after a line that held it up.
 * One turn of the loop is not enough: a request needs several round trips to the database.
 */
const PAUSE_MS = 25
const pause = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, PAUSE_MS)))

const decodeHeader = decodeCanonical(ResultHeader, FIXED_BYTES)
const decodeExecution = decodeCanonical(Execution, LIMITS.resultBytes)

/**
 * Strict decode of an uploaded body. Stops at the first line past `bounds`, and lets other fibers
 * run between lines, so one hostile body can neither fill memory nor hold up a server.
 */
export const decodeResult = Effect.fnUntraced(function* (
  bytes: Uint8Array,
  bounds: ResultBounds = { executions: LIMITS.executions, maxTokens: LIMITS.tokens },
): Effect.fn.Return<DecodedResult, DecodeError> {
  const maxBytes = resultBytesLimit(bounds)
  if (bytes.length > maxBytes)
    return yield* new DecodeError({ message: `larger than ${maxBytes} bytes` })
  let header: ResultHeader | undefined
  const executions: Array<Execution> = []
  const executionDigests: Array<string> = []
  let start = 0
  while (start < bytes.length) {
    const end = bytes.indexOf(0x0a, start)
    if (end === -1) return yield* new DecodeError({ message: "last line has no newline" })
    if (executions.length === bounds.executions)
      return yield* new DecodeError({ message: `more than ${bounds.executions} executions` })
    const line = bytes.subarray(start, end)
    const began = performance.now()
    const at = header === undefined ? "header" : `execution ${executions.length}`
    const fail = (message: string) => new DecodeError({ message: `${at}: ${message}` })
    const maxValues =
      FIXED_VALUES + (header === undefined ? 0 : bounds.maxTokens * VALUES_PER_TOKEN)
    if (valuesIn(line) > maxValues) return yield* fail("too many values")
    const located = Effect.mapError((e: DecodeError) => fail(e.message))
    if (header === undefined) header = yield* located(decodeHeader(line))
    else {
      const execution = yield* located(decodeExecution(line))
      if (execution.tokens.ids.length > bounds.maxTokens)
        return yield* fail(`more than ${bounds.maxTokens} tokens`)
      executions.push(execution)
      executionDigests.push(digestBytes(line))
    }
    start = end + 1
    yield* performance.now() - began > PAUSE_MS ? pause : Effect.yieldNow
  }
  if (header === undefined) return yield* new DecodeError({ message: "empty body" })
  return { header, executions, digest: digestBytes(bytes), executionDigests }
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
