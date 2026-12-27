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
    promptTokens: Schema.NullOr(Count),
    cachedPromptTokens: Schema.NullOr(Count),
    completionTokens: Schema.NullOr(Count),
    reasoningTokens: Schema.NullOr(Count),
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
    timeToFirstTokenMs: Schema.NullOr(NonNegative),
    prefillTokensPerSecond: Schema.NullOr(NonNegative),
    decodeTokensPerSecond: Schema.NullOr(NonNegative),
    wallTimeMs: NonNegative,
  }),
  peakMemoryBytes: Schema.NullOr(Count),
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

const decodeHeader = decodeCanonical(ResultHeader, LIMITS.bodyBytes)
const decodeExecution = decodeCanonical(Execution, LIMITS.resultLineBytes)

/** Strict decode of an uploaded body. Works line by line, so no string holds the whole body. */
export const decodeResult = Effect.fnUntraced(function* (
  bytes: Uint8Array,
): Effect.fn.Return<DecodedResult, DecodeError> {
  if (bytes.length > LIMITS.resultBytes)
    return yield* new DecodeError({ message: `larger than ${LIMITS.resultBytes} bytes` })
  let header: ResultHeader | undefined
  const executions: Array<Execution> = []
  const executionDigests: Array<string> = []
  let start = 0
  while (start < bytes.length) {
    const end = bytes.indexOf(0x0a, start)
    if (end === -1) return yield* new DecodeError({ message: "last line has no newline" })
    if (executions.length === LIMITS.executions)
      return yield* new DecodeError({ message: `more than ${LIMITS.executions} executions` })
    const line = bytes.subarray(start, end)
    const at = header === undefined ? "header" : `execution ${executions.length}`
    const located = Effect.mapError(
      (e: DecodeError) => new DecodeError({ message: `${at}: ${e.message}` }),
    )
    if (header === undefined) header = yield* located(decodeHeader(line))
    else {
      executions.push(yield* located(decodeExecution(line)))
      executionDigests.push(digestBytes(line))
    }
    start = end + 1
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
