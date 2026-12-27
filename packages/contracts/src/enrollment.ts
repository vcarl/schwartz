/** Enrollment (SPEC §6.4) and advertisements (SPEC §6.5). */
import { Schema } from "effect"
import { digestOf } from "./canonical.ts"
import { keyIdOf, workerIdOf } from "./keys.ts"
import {
  Digest,
  Handle,
  KeyId,
  Label,
  ListOf,
  Platform,
  PositiveInt,
  PublicKey,
  Signature,
  Timestamp,
  WorkerId,
} from "./primitives.ts"

export const HardwareProfile = Schema.Struct({
  chip: Label(128),
  cpuCores: PositiveInt,
  memoryBytes: PositiveInt,
  /** Null when the runtime uses the CPU, or memory shared with it. */
  gpu: Schema.NullOr(Schema.Struct({ model: Label(128), memoryBytes: PositiveInt })),
  os: Label(64),
})
export type HardwareProfile = typeof HardwareProfile.Type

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

/** Signed by the machine key. The owner passes it to the coordinator by hand in M0. */
export const EnrollmentRequest = Schema.Struct({
  kind: Schema.Literal("enrollment-request"),
  node: KeyId,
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
  /** Null until the pairing ceremony and calibration exist: nobody compared or measured anything. */
  fingerprintWords: Schema.Null,
  calibration: Schema.Null,
  operatorApproval: Schema.Null,
  enrolledAt: Timestamp,
  coordinatorKeyId: KeyId,
  signature: Signature,
}).check(
  Schema.makeFilter(derivedIdsMatch),
  Schema.makeFilter((r) => r.workerId === workerIdOf(r.machineKeyId)),
)
export type EnrollmentRecord = typeof EnrollmentRecord.Type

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
