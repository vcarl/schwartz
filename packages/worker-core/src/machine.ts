/** The machine key, what the machine reports about itself, and the signed requests it makes. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import { join } from "node:path"
import {
  type Advertisement,
  type EnrollmentRequest,
  exportPrivateKey,
  generateKeyPair,
  type HardwareProfile,
  hardwareIdOf,
  importPrivateKey,
  type KeyPair,
  keyIdOf,
  signObject,
  workerIdOf,
} from "@schwartz/contracts"

const KEY_FILE = "machine-key.pem"
const HARDWARE_FILE = "hardware-id"
const GIB = 2 ** 30

/** SPEC §4.3: chip, memory, cores and OS version, nothing that names the host or its owner. */
export const probeHardware = (): HardwareProfile => ({
  chip: (os.cpus()[0]?.model.trim() || "unknown").slice(0, 128),
  cpuCores: os.availableParallelism(),
  memoryBytes: os.totalmem(),
  gpu: null,
  os: `${os.type()} ${os.release()}`.slice(0, 64),
})

export interface Machine {
  readonly pair: KeyPair
  readonly workerId: string
  /** The node: the id of the coordinator's first key (SPEC §6.4). */
  readonly node: string
  readonly hardwareProfile: HardwareProfile
  readonly hardwareId: string
  readonly hardwareClass: string
  /** Names only this host knows; a result holding one is not sealed. */
  readonly privateNames: ReadonlyArray<string>
}

/** `create` makes the key if the home has none; otherwise a missing key is an error. */
export const loadMachine = (
  home: string,
  coordinatorPublicKey: string,
  create: boolean,
): Machine => {
  const path = join(home, KEY_FILE)
  if (!existsSync(path)) {
    if (!create) throw new Error("no machine key in WORKER_HOME; run `init` first")
    mkdirSync(home, { recursive: true, mode: 0o700 })
    writeFileSync(path, exportPrivateKey(generateKeyPair()), { mode: 0o600, flag: "wx" })
  }
  const pair = importPrivateKey(readFileSync(path, "utf8"))
  const hardwareProfile = probeHardware()
  // SPEC §4.3: results carry the hardware id the machine enrolled with; any other fails intake.
  const idPath = join(home, HARDWARE_FILE)
  const hardwareId = hardwareIdOf(hardwareProfile)
  // The saved id is never replaced: the coordinator keeps refusing this key at the old one.
  if (existsSync(idPath) ? readFileSync(idPath, "utf8") !== hardwareId : !create)
    throw new Error(
      "the hardware changed since this WORKER_HOME was enrolled; set a new WORKER_HOME, run `init` there and enroll that",
    )
  if (create && !existsSync(idPath)) writeFileSync(idPath, hardwareId)
  return {
    pair,
    workerId: workerIdOf(pair.keyId),
    node: keyIdOf(coordinatorPublicKey),
    hardwareProfile,
    hardwareId,
    hardwareClass:
      `${hardwareProfile.chip}, ${Math.round(hardwareProfile.memoryBytes / GIB)} GiB, cpu`.slice(
        0,
        128,
      ),
    privateNames: [os.hostname(), os.userInfo().username, os.homedir()],
  }
}

const now = () => new Date().toISOString()

export const enrollmentRequest = (m: Machine, workerBuild: string): EnrollmentRequest =>
  signObject(m.pair, {
    kind: "enrollment-request" as const,
    node: m.node,
    machinePublicKey: m.pair.publicKey,
    machineKeyId: m.pair.keyId,
    platform: process.platform === "darwin" ? ("macos" as const) : ("linux" as const),
    hardwareProfile: m.hardwareProfile,
    hardwareId: m.hardwareId,
    hardwareClass: m.hardwareClass,
    workerBuild,
    signedAt: now(),
  })

export const advertisement = (
  m: Machine,
  runtimeBuild: string,
  modelSpecs: ReadonlyArray<string>,
): Advertisement =>
  signObject(m.pair, {
    kind: "advertisement" as const,
    workerId: m.workerId,
    hardwareClass: m.hardwareClass,
    runtimeBuilds: [runtimeBuild],
    modelSpecs,
    region: "ZZ",
    availability: { status: "online" as const },
    maxMemoryForJobs: m.hardwareProfile.memoryBytes,
    signedAt: now(),
  })

/** SPEC §6.8: every request carries `kind`, `node`, `machineKeyId`, `signedAt`, then its fields. */
export const signRequest = <const K extends string, F extends object>(
  m: Machine,
  kind: K,
  fields: F,
) =>
  signObject(m.pair, {
    kind,
    node: m.node,
    machineKeyId: m.pair.keyId,
    signedAt: now(),
    ...fields,
  })
