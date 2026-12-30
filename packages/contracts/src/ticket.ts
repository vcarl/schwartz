/** Tickets (SPEC §6.1) and receipts (SPEC §6.3), signed by the coordinator. */
import { Schema } from "effect"
import {
  AttestationTier,
  Count,
  Digest,
  DigestList,
  KeyId,
  Label,
  LIMITS,
  ListOf,
  Nonce,
  PositiveInt,
  ReleaseId,
  Requester,
  Seed,
  Signature,
  Text,
  Timestamp,
  TokenLimit,
  Uuid,
  WorkerId,
  Workload,
} from "./primitives.ts"

export const ReleaseRef = Schema.Struct({ id: ReleaseId, itemSetDigest: Digest })

export const Ticket = Schema.Struct({
  kind: Schema.Literal("ticket"),
  node: KeyId,
  ticketId: Uuid,
  jobId: Uuid,
  workload: Workload,
  modelSpecDigest: Digest,
  runtimeBuild: Digest,
  inputs: DigestList(LIMITS.inputs),
  samples: PositiveInt.check(Schema.isLessThanOrEqualTo(LIMITS.samples)),
  maxTokens: TokenLimit,
  /** `seeds[i][s]` is for `inputs[i]`, sample `s`. */
  seeds: ListOf(ListOf(Seed, LIMITS.samples), LIMITS.inputs),
  release: ReleaseRef,
  workerId: WorkerId,
  machineKeyId: KeyId,
  operatorId: Uuid,
  requiresAttestation: AttestationTier,
  requester: Requester,
  nonce: Nonce,
  issuedAt: Timestamp,
  acceptBy: Timestamp,
  expiresAt: Timestamp,
  coordinatorKeyId: KeyId,
  signature: Signature,
}).check(
  Schema.makeFilter(
    (t) =>
      (t.seeds.length === t.inputs.length && t.seeds.every((s) => s.length === t.samples)) ||
      "Expected one seed per input and sample",
  ),
  Schema.makeFilter(
    (t) => t.inputs.length * t.samples <= LIMITS.executions || "Expected fewer executions",
  ),
)
export type Ticket = typeof Ticket.Type

/**
 * Intake checks in SPEC §5.3 order (1, 2, 4-9; check 3 needs attested workers). The first two
 * refuse a submission without a receipt; the rest reject it with one.
 */
export const INTAKE_CHECKS = [
  "envelope",
  "ticket",
  "body",
  "runtime",
  "executions",
  "privacy",
  "timing",
  "replay",
] as const
export const IntakeCheck = Schema.Literals(INTAKE_CHECKS)
export type IntakeCheck = typeof IntakeCheck.Type

export const Receipt = Schema.Struct({
  kind: Schema.Literal("receipt"),
  resultDigest: Digest,
  ticketDigest: Digest,
  verdict: Schema.Literals(["accepted", "rejected"]),
  /** Checks passed, in order. */
  checks: ListOf(IntakeCheck, INTAKE_CHECKS.length),
  /** Both null when accepted, both set when rejected. */
  failedCheck: Schema.NullOr(IntakeCheck),
  reason: Schema.NullOr(Text(1_000)),
  requester: Requester,
  receivedAt: Timestamp,
  logIndex: Count,
  coordinatorKeyId: KeyId,
  signature: Signature,
}).check(
  Schema.makeFilter((r) => {
    const failed = r.verdict === "rejected"
    return (
      ((r.failedCheck !== null) === failed && (r.reason !== null) === failed) ||
      "Expected a failed check and reason exactly when rejected"
    )
  }),
)
export type Receipt = typeof Receipt.Type

export const RuntimeRef = Schema.Struct({
  family: Label(32),
  version: Label(64),
  backend: Label(32),
  artifactDigest: Digest,
})
export type RuntimeRef = typeof RuntimeRef.Type

/**
 * A worker whose last `failures` tickets for this model spec all failed gets no more for it before
 * `until` (SPEC §4.6).
 */
export const Pause = Schema.Struct({
  model: Schema.Struct({ digest: Digest, name: Label(128) }),
  failures: PositiveInt,
  until: Timestamp,
})
export type Pause = typeof Pause.Type

/**
 * Reasons for which a worker releases a ticket through no fault of its own: they pause it for the job,
 * but do not count for `Pause`, nor among the job's attempts (SPEC §4.6). A worker that lies about them
 * gains no more than its operator can have with Resume, and costs the job time but no attempt.
 */
export const BLAMELESS = {
  input: "could not fetch an input",
  upload: "could not upload the result",
  stopping: "worker shutting down",
} as const
