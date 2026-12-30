/**
 * What the owner submits with `job add`. It has no place for expected answers: whoever asks
 * keeps those (SPEC §3.5). It holds the job's purpose, which workers never learn (SPEC §6.7), so
 * import it from services, never from a worker.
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
  Timestamp,
  TokenLimit,
  Workload,
} from "./primitives.ts"
import { ReleaseRef } from "./ticket.ts"
import { Purpose, ServiceClass } from "./usage.ts"

export const JobItem = Schema.Struct({
  /** `challenge/item`, unique in the job. */
  key: Label(128),
  input: InputBlob,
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
