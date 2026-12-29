/** Enrollment (SPEC §6.4) and advertisements (SPEC §6.5). */
import { Schema } from "effect"
import { digestOf } from "./canonical.ts"
import { keyIdOf, workerIdOf } from "./keys.ts"
import {
  Digest,
  FingerprintWords,
  Handle,
  HardwareProfile,
  KeyId,
  Label,
  ListOf,
  Platform,
  PositiveInt,
  PublicKey,
  Signature,
  Timestamp,
  Token,
  WorkerId,
} from "./primitives.ts"
import { fingerprintWordsOf } from "./words.ts"

/**
 * Changes when the probed hardware does, which requires re-enrollment (SPEC §4.3). The OS version
 * is left out: an update changes it, and it is not hardware.
 */
export const hardwareIdOf = ({ os: _os, ...hardware }: HardwareProfile): string =>
  digestOf(hardware)

const machine = {
  machinePublicKey: PublicKey,
  machineKeyId: KeyId,
  platform: Platform,
  hardwareProfile: HardwareProfile,
  hardwareId: Digest,
  /** (chip or GPU model, memory band, backend) as one label (SPEC §4.11). */
  hardwareClass: Label(128),
  workerBuild: Digest,
}

const derivedIdsMatch = (m: {
  readonly machinePublicKey: string
  readonly machineKeyId: string
  readonly hardwareProfile: HardwareProfile
  readonly hardwareId: string
}) =>
  (keyIdOf(m.machinePublicKey) === m.machineKeyId &&
    hardwareIdOf(m.hardwareProfile) === m.hardwareId) ||
  "Expected ids derived from the key and hardware profile"

/** Signed by the machine key. */
export const EnrollmentRequest = Schema.Struct({
  kind: Schema.Literal("enrollment-request"),
  node: KeyId,
  /** From the operator's console. Null only in a request the owner enrolls by hand. */
  token: Schema.NullOr(Token),
  ...machine,
  signedAt: Timestamp,
  signature: Signature,
}).check(Schema.makeFilter(derivedIdsMatch))
export type EnrollmentRequest = typeof EnrollmentRequest.Type

/** Signed by the coordinator and logged. */
export const EnrollmentRecord = Schema.Struct({
  kind: Schema.Literal("enrollment"),
  workerId: WorkerId,
  operatorHandle: Handle,
  ...machine,
  attestation: Schema.Struct({ tier: Schema.Literal("none") }),
  fingerprintWords: FingerprintWords,
  /** Null until calibration jobs exist. */
  calibration: Schema.Null,
  /**
   * Digest of the passkey assertion that confirmed the words. Null when the owner enrolled the
   * machine by hand, so nobody compared them.
   */
  operatorApproval: Schema.NullOr(Digest),
  enrolledAt: Timestamp,
  coordinatorKeyId: KeyId,
  signature: Signature,
}).check(
  Schema.makeFilter(derivedIdsMatch),
  Schema.makeFilter((r) => r.workerId === workerIdOf(r.machineKeyId)),
  Schema.makeFilter(
    (r) =>
      r.fingerprintWords.join() === fingerprintWordsOf(r.machineKeyId).join() ||
      "Expected the words of the machine key",
  ),
)
export type EnrollmentRecord = typeof EnrollmentRecord.Type

/** Where a machine's enrollment stands (SPEC §4.3). */
export const EnrollmentStatus = Schema.Union([
  /** Waiting for the operator, who compares these words with the console's. */
  Schema.Struct({
    status: Schema.Literal("pending"),
    fingerprintWords: FingerprintWords,
    expiresAt: Timestamp,
  }),
  Schema.Struct({ status: Schema.Literal("enrolled"), record: EnrollmentRecord }),
  /** Final. The operator needs a new token. */
  Schema.Struct({
    status: Schema.Literal("refused"),
    reason: Schema.Literals([
      /** Unknown, expired or used before. Nothing says which. */
      "bad-token",
      /** A second request came with the same token. */
      "token-reused",
      "discarded",
      /** Nobody confirmed the words in time. */
      "expired",
    ]),
  }),
])
export type EnrollmentStatus = typeof EnrollmentStatus.Type

/**
 * The arguments that pair a machine, as the console shows them and `worker` takes them. Each value
 * is joined with `=`, since a token may start with a dash.
 */
export const enrollArguments = (pairing: {
  readonly coordinatorUrl: string
  readonly coordinatorPublicKey: string
  readonly token: string
  /** Null if the node offers no updates (SPEC §4.16). */
  readonly releaseKey: string | null
}): string =>
  `enroll --coordinator=${pairing.coordinatorUrl} --coordinator-key=${pairing.coordinatorPublicKey} --token=${pairing.token}${pairing.releaseKey === null ? "" : ` --release-key=${pairing.releaseKey}`}`

/** A worker's current claim of what it offers, signed by its machine key. */
export const Advertisement = Schema.Struct({
  kind: Schema.Literal("advertisement"),
  workerId: WorkerId,
  hardwareClass: Label(128),
  runtimeBuilds: ListOf(Digest, 64),
  modelSpecs: ListOf(Digest, 1_000),
  /** ISO 3166 country code. */
  region: Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/)),
  availability: Schema.Struct({ status: Schema.Literals(["online", "draining", "offline"]) }),
  maxMemoryForJobs: PositiveInt,
  signedAt: Timestamp,
  signature: Signature,
})
export type Advertisement = typeof Advertisement.Type
