/** Usage records (SPEC §6.7). Private to the node: never published or sent to a worker. */
import { Schema } from "effect"
import {
  AttestationTier,
  Count,
  Digest,
  KeyId,
  Label,
  ListOf,
  NonNegative,
  PositiveInt,
  Requester,
  Text,
  Timestamp,
  Uuid,
  WorkerId,
  Workload,
} from "./primitives.ts"

export const Purpose = Schema.Literals(["requested", "recheck", "canary", "calibration"])
export type Purpose = typeof Purpose.Type
export const ServiceClass = Schema.Literals(["firm", "interruptible"])

/** What one side measured. Null means unknown, never zero. */
export const UsageCounts = Schema.Struct({
  inputTokens: Schema.NullOr(Count),
  cachedInputTokens: Schema.NullOr(Count),
  outputTokens: Schema.NullOr(Count),
  reasoningTokens: Schema.NullOr(Count),
  computeSeconds: Schema.NullOr(NonNegative),
})
export type UsageCounts = typeof UsageCounts.Type

export const UsageQuantity = Schema.Struct({
  purpose: Purpose,
  executionsRequested: Count,
  executionsCompleted: Schema.NullOr(Count),
  executionsTruncated: Schema.NullOr(Count),
  workerCounts: UsageCounts,
  nodeCounts: UsageCounts,
})

export const UsageRecord = Schema.Struct({
  recordId: Uuid,
  corrects: Schema.NullOr(Uuid),
  recordedAt: Timestamp,

  node: KeyId,
  requesterAccount: Requester,
  requesterReference: Label(128),
  operatorId: Uuid,
  workerId: WorkerId,
  supplierAccount: Label(128),

  jobId: Uuid,
  ticketId: Uuid,
  attempt: PositiveInt,
  workload: Workload,
  purpose: Purpose,
  modelSpecDigest: Digest,
  runtimeBuild: Digest,
  hardwareClass: Label(128),
  attestationTier: AttestationTier,

  tokenLimit: PositiveInt,
  deadline: Schema.NullOr(Timestamp),
  serviceClass: ServiceClass,

  /** One line per purpose present in the job. */
  quantities: ListOf(UsageQuantity, 4),

  queuedAt: Timestamp,
  leasedAt: Timestamp,
  startedAt: Schema.NullOr(Timestamp),
  finishedAt: Schema.NullOr(Timestamp),
  acceptedAt: Schema.NullOr(Timestamp),

  outcome: Schema.Literals([
    "accepted",
    "rejected",
    "expired",
    "released",
    "cancelled",
    "withdrawn",
  ]),
  reason: Schema.NullOr(Text(1_000)),
})
export type UsageRecord = typeof UsageRecord.Type
