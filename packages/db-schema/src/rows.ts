/** One codec per table. Decode what a query returns: `Schema.decodeUnknownEffect(TicketRow)`. */
import {
  Advertisement,
  AttestationTier,
  EnrollmentRecord,
  EnrollmentRequest,
  LogEntry,
  ModelSpec,
  Purpose,
  Receipt,
  ReleaseRef,
  Requester,
  ServiceClass,
  Ticket,
  UpdateStatusRequest,
  UsageRecord,
  WeightsSources,
  Workload,
} from "@schwartz/contracts"
import { Role } from "@schwartz/contracts/console"
import { ScorerConfig } from "@schwartz/contracts/job-file"
import { Schema } from "effect"

const Time = Schema.Date

export const OperatorRow = Schema.Struct({
  id: Schema.String,
  handle: Schema.String,
  role: Role,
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
  lastSeenAt: Schema.NullOr(Time),
  drainedAt: Schema.NullOr(Time),
  drainedBy: Schema.NullOr(Schema.String),
  revokedAt: Schema.NullOr(Time),
  updateStatus: Schema.NullOr(UpdateStatusRequest),
})
export type WorkerRow = typeof WorkerRow.Type

/** `tokenSha` here and below is the SHA-256 of the token's text; the token is stored nowhere. */
export const InviteRow = Schema.Struct({
  tokenSha: Schema.String,
  role: Role,
  createdBy: Schema.NullOr(Schema.String),
  forOperator: Schema.NullOr(Schema.String),
  createdAt: Time,
  expiresAt: Time,
  usedBy: Schema.NullOr(Schema.String),
})
export type InviteRow = typeof InviteRow.Type

export const PasskeyRow = Schema.Struct({
  credentialId: Schema.String,
  operatorId: Schema.String,
  publicKey: Schema.Uint8Array,
  counter: Schema.BigInt,
  transports: Schema.Array(Schema.String),
  createdAt: Time,
})
export type PasskeyRow = typeof PasskeyRow.Type

export const ChallengeRow = Schema.Struct({
  challenge: Schema.String,
  purpose: Schema.Literals(["sign-up", "sign-in", "confirm-enrollment", "revoke-worker"]),
  operatorId: Schema.NullOr(Schema.String),
  /** The handle, enrollment id or worker id that the answer approves. */
  subject: Schema.NullOr(Schema.String),
  expiresAt: Time,
})
export type ChallengeRow = typeof ChallengeRow.Type

export const SessionRow = Schema.Struct({
  tokenSha: Schema.String,
  operatorId: Schema.String,
  createdAt: Time,
  expiresAt: Time,
})
export type SessionRow = typeof SessionRow.Type

export const EnrollmentTokenRow = Schema.Struct({
  ...SessionRow.fields,
  usedAt: Schema.NullOr(Time),
})
export type EnrollmentTokenRow = typeof EnrollmentTokenRow.Type

const {
  kind: _kind,
  node: _node,
  token: _token,
  signedAt: _signedAt,
  signature: _signature,
  ...machine
} = EnrollmentRequest.fields

/** Insert everything but `machineKeyId`, which is generated. */
export const EnrollmentRow = Schema.Struct({
  id: Schema.String,
  tokenSha: Schema.String,
  operatorId: Schema.String,
  machineKeyId: Schema.String,
  machine: Schema.Struct(machine),
  address: Schema.String,
  state: Schema.Literals(["pending", "confirmed", "discarded", "voided"]),
  requestedAt: Time,
  expiresAt: Time,
  /** Set when it was discarded or voided. One that expired ended at `expiresAt`. */
  endedAt: Schema.NullOr(Time),
  assertion: Schema.NullOr(Schema.JsonObject),
})
export type EnrollmentRow = typeof EnrollmentRow.Type

export const RuntimeBuildRow = Schema.Struct({
  digest: Schema.String,
  /** Null: it serves nothing until it is added again with one (SPEC §4.5). */
  family: Schema.NullOr(Schema.String),
  addedAt: Time,
})
export type RuntimeBuildRow = typeof RuntimeBuildRow.Type

export const ModelSpecRow = Schema.Struct({
  digest: Schema.String,
  /** Of a retired one, only what the current format reads: its digest covers more. */
  spec: ModelSpec,
  sources: WeightsSources,
  retired: Schema.Boolean,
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

/** Any ticket ever signed: those from before the job had the limit have no `maxTokens` (SPEC §6.1). */
export const StoredTicket = Schema.Struct({
  ...Ticket.fields,
  maxTokens: Schema.optionalKey(Ticket.fields.maxTokens),
})

/** For live tickets, which all have a limit. Read the `ticket` of an old one as `StoredTicket`. */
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
