/** One codec per table. Decode what a query returns: `Schema.decodeUnknownEffect(TicketRow)`. */
import {
  Advertisement,
  AttestationTier,
  EnrollmentRecord,
  LogEntry,
  ModelSpec,
  Purpose,
  Receipt,
  ReleaseRef,
  Requester,
  ServiceClass,
  Ticket,
  UsageRecord,
  Workload,
} from "@schwartz/contracts"
import { ScorerConfig } from "@schwartz/contracts/job-file"
import { Schema } from "effect"

const Time = Schema.Date

export const OperatorRow = Schema.Struct({
  id: Schema.String,
  handle: Schema.String,
  admittedAt: Time,
})
export type OperatorRow = typeof OperatorRow.Type

export const WorkerRow = Schema.Struct({
  id: Schema.String,
  operatorId: Schema.String,
  machineKeyId: Schema.String,
  supplierAccount: Schema.String,
  enrollment: EnrollmentRecord,
  advertisement: Schema.NullOr(Advertisement),
  revokedAt: Schema.NullOr(Time),
})
export type WorkerRow = typeof WorkerRow.Type

export const RuntimeBuildRow = Schema.Struct({ digest: Schema.String, addedAt: Time })
export type RuntimeBuildRow = typeof RuntimeBuildRow.Type

export const ModelSpecRow = Schema.Struct({
  digest: Schema.String,
  spec: ModelSpec,
  addedAt: Time,
})
export type ModelSpecRow = typeof ModelSpecRow.Type

export const JobState = Schema.Literals(["queued", "leased", "accepted", "abandoned"])

export const JobRow = Schema.Struct({
  id: Schema.String,
  requester: Requester,
  requesterReference: Schema.String,
  workload: Workload,
  purpose: Purpose,
  modelSpecDigest: Schema.String,
  release: ReleaseRef,
  requiresAttestation: AttestationTier,
  samples: Schema.Int,
  tokenLimit: Schema.Int,
  deadline: Schema.NullOr(Time),
  serviceClass: ServiceClass,
  state: JobState,
  attempts: Schema.Int,
  attemptLimit: Schema.Int,
  queuedAt: Time,
})
export type JobRow = typeof JobRow.Type

/** Private: `scorer` holds the expected answer (SPEC §3.5). */
export const JobItemRow = Schema.Struct({
  jobId: Schema.String,
  position: Schema.Int,
  itemKey: Schema.String,
  inputDigest: Schema.String,
  scorer: ScorerConfig,
})
export type JobItemRow = typeof JobItemRow.Type

export const TicketState = Schema.Literals([
  "live",
  "accepted",
  "rejected",
  "expired",
  "released",
  "cancelled",
])

export const TicketRow = Schema.Struct({
  id: Schema.String,
  jobId: Schema.String,
  workerId: Schema.String,
  attempt: Schema.Int,
  digest: Schema.String,
  ticket: Ticket,
  issuedAt: Time,
  leaseExpiresAt: Time,
  acceptedAt: Schema.NullOr(Time),
  progress: Schema.Int,
  state: TicketState,
  endedAt: Schema.NullOr(Time),
})
export type TicketRow = typeof TicketRow.Type

/** Insert only `ticketId` and `receipt`; the rest is generated. */
export const ReceiptRow = Schema.Struct({
  ticketId: Schema.String,
  receipt: Receipt,
  resultDigest: Schema.String,
  verdict: Schema.Literals(["accepted", "rejected"]),
  logIndex: Schema.Int,
})
export type ReceiptRow = typeof ReceiptRow.Type

export const ExecutionRow = Schema.Struct({
  digest: Schema.String,
  ticketId: Schema.String,
  inputDigest: Schema.String,
  sample: Schema.Int,
})
export type ExecutionRow = typeof ExecutionRow.Type

export const GradeRow = Schema.Struct({
  executionDigest: Schema.String,
  scorerDigest: Schema.String,
  score: Schema.Finite,
  detail: Schema.NullOr(Schema.String),
  gradedAt: Time,
})
export type GradeRow = typeof GradeRow.Type

/** Insert only `entry`; the rest is generated. */
export const LogEntryRow = Schema.Struct({
  index: Schema.Int,
  prevHash: Schema.String,
  hash: Schema.String,
  entry: LogEntry,
})
export type LogEntryRow = typeof LogEntryRow.Type

/** Insert only `record`; the rest is generated. */
export const UsageRecordRow = Schema.Struct({
  recordId: Schema.String,
  corrects: Schema.NullOr(Schema.String),
  ticketId: Schema.String,
  jobId: Schema.String,
  record: UsageRecord,
})
export type UsageRecordRow = typeof UsageRecordRow.Type
