/** The machine key, what the machine reports about itself, and the signed requests it makes. */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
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
import { hardwareClassOf, probeHardware } from "./hardware.ts"

// Another form of these files raises the number in apps/worker/host (SPEC §5.8).
const KEY_FILE = "machine-key.pem"
const HARDWARE_FILE = "hardware-id"
const CLASS_FILE = "hardware-class"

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

export const hasMachineKey = (home: string): boolean => existsSync(join(home, KEY_FILE))

/** Empty in a container whose user has no name. */
const userName = (): string => {
  try {
    return os.userInfo().username
  } catch {
    return ""
  }
}

export class HardwareChanged extends Error {
  constructor() {
    super(
      "the hardware or the runtime's backend changed since this machine was enrolled, so it has to join again: `schwartz-worker join`. Its models stay",
    )
  }
}

/** `create` makes the key if the home has none; otherwise a missing key is an error. */
export const loadMachine = (
  home: string,
  coordinatorPublicKey: string,
  create: boolean,
  /** The runtime's backend, which the hardware class names (SPEC §4.11). */
  backend: string,
): Machine => {
  const path = join(home, KEY_FILE)
  if (!existsSync(path)) {
    if (!create) throw new Error("no machine key in WORKER_HOME; run `init` first")
    mkdirSync(home, { recursive: true, mode: 0o700 })
    writeFileSync(path, exportPrivateKey(generateKeyPair()), { mode: 0o600, flag: "wx" })
  }
  const pair = importPrivateKey(readFileSync(path, "utf8"))
  const hardwareProfile = probeHardware(backend)
  const hardwareId = hardwareIdOf(hardwareProfile)
  const hardwareClass = hardwareClassOf(hardwareProfile, backend)
  // SPEC §4.3: results carry the hardware id the machine enrolled with, and usage records its class.
  // What was saved is never replaced: the coordinator keeps this key's enrollment as it was.
  const enrolled = [
    [join(home, HARDWARE_FILE), hardwareId],
    [join(home, CLASS_FILE), hardwareClass],
  ] as const
  if (
    enrolled.some(([path, now]) =>
      existsSync(path) ? readFileSync(path, "utf8") !== now : !create,
    )
  )
    throw new HardwareChanged()
  if (create) for (const [path, now] of enrolled) if (!existsSync(path)) writeFileSync(path, now)
  return {
    pair,
    workerId: workerIdOf(pair.keyId),
    node: keyIdOf(coordinatorPublicKey),
    hardwareProfile,
    hardwareId,
    hardwareClass,
    privateNames: [os.hostname(), userName(), os.homedir()],
  }
}

const now = () => new Date().toISOString()

/**
 * Sets the machine key aside, so that `loadMachine` makes a new one: for a machine whose hardware
 * changed or whose key was revoked, which enrolls again as a new worker (SPEC §4.3).
 */
export const retireKey = (home: string): void => {
  const path = join(home, KEY_FILE)
  if (existsSync(path)) {
    const { keyId } = importPrivateKey(readFileSync(path, "utf8"))
    renameSync(path, join(home, `machine-key.${workerIdOf(keyId)}.old.pem`))
  }
  for (const file of [HARDWARE_FILE, CLASS_FILE]) rmSync(join(home, file), { force: true })
}

/** `token` is null in a request the owner enrolls by hand. */
export const enrollmentRequest = (
  m: Machine,
  workerBuild: string,
  token: string | null = null,
): EnrollmentRequest =>
  signObject(m.pair, {
    kind: "enrollment-request" as const,
    node: m.node,
    token,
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
    // A model has to fit in the GPUs, where there are any.
    maxMemoryForJobs:
      m.hardwareProfile.gpus.reduce((sum, gpu) => sum + gpu.memoryBytes, 0) ||
      m.hardwareProfile.memoryBytes,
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
