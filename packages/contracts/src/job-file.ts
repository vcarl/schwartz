/**
 * What the owner submits with `job add`. The only place expected answers and scorer configs
 * appear: workers have neither (SPEC §3.5, §7.2). Import it from services, never from a worker.
 */
import { Schema } from "effect"
import { digestOf } from "./canonical.ts"
import { InputBlob } from "./model-spec.ts"
import {
  AttestationTier,
  Digest,
  Label,
  LIMITS,
  PositiveInt,
  Requester,
  Text,
  Timestamp,
  TokenLimit,
  Workload,
} from "./primitives.ts"
import { ReleaseRef } from "./ticket.ts"
import { Purpose, ServiceClass } from "./usage.ts"

/**
 * `extract` is a regex whose last match (first group) is compared; without it the trimmed output
 * is compared with the trimmed expected answer (SPEC §7.2).
 */
const ExactMatch = Schema.Struct({
  kind: Schema.Literal("exact-match"),
  expected: Text(65_536),
  extract: Schema.optionalKey(Text(1_024)),
  ignoreCase: Schema.optionalKey(Schema.Boolean),
  aliases: Schema.optionalKey(Schema.Array(Text(4_096)).check(Schema.isMaxLength(32))),
})

/** The model's code runs with `testCode` appended, in the grading sandbox (SPEC §5.2, §7.2). */
const CodeExec = Schema.Struct({
  kind: Schema.Literal("code-exec"),
  language: Schema.Literal("python"),
  testCode: Text(65_536),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 30_000 })),
  ),
})

export const ScorerConfig = Schema.Union([ExactMatch, CodeExec])
export type ScorerConfig = typeof ScorerConfig.Type

export const JobItem = Schema.Struct({
  /** `challenge/item`, unique in the job. */
  key: Label(128),
  input: InputBlob,
  scorer: ScorerConfig,
})
export type JobItem = typeof JobItem.Type

const allDifferent = (xs: ReadonlyArray<string>) => new Set(xs).size === xs.length

export const JobFile = Schema.Struct({
  requester: Requester,
  /** The requester's own id and idempotency key (SPEC §6.7). */
  requesterReference: Label(128),
  workload: Workload,
  purpose: Purpose,
  modelSpecDigest: Digest,
  release: ReleaseRef,
  requiresAttestation: AttestationTier,
  samples: PositiveInt.check(Schema.isLessThanOrEqualTo(LIMITS.samples)),
  /** Per answer, reasoning included. The release fixes it for the challenge (SPEC §7.2). */
  maxTokens: TokenLimit,
  terms: Schema.Struct({ deadline: Schema.NullOr(Timestamp), serviceClass: ServiceClass }),
  items: Schema.Array(JobItem).check(
    Schema.isBetweenLength(1, LIMITS.inputs),
    Schema.makeFilter(
      (items) =>
        (allDifferent(items.map((i) => i.key)) &&
          allDifferent(items.map((i) => digestOf(i.input)))) ||
        "Expected no repeated item key or input",
    ),
  ),
}).check(
  Schema.makeFilter(
    (j) => j.items.length * j.samples <= LIMITS.executions || "Expected fewer executions",
  ),
)
export type JobFile = typeof JobFile.Type
