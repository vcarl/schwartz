/** Preflight (SPEC §5.6): everything a ticket will need, checked at once, each failure with its fix. */
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statfsSync,
} from "node:fs"
import { join } from "node:path"
import { digestOf, type RuntimeRef, SchwartzApi } from "@schwartz/contracts"
import { Effect } from "effect"
import { HttpClient } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { isOldNode, maxBodySize, oldNodeAdvice } from "./coordinator.ts"
import { missingWeights } from "./download.ts"
import { nvidiaSmi, parseGpus } from "./hardware.ts"
import { describeRuntime } from "./llamacpp.ts"
import { HardwareChanged, hasMachineKey, loadMachine, signRequest } from "./machine.ts"
import { idleModels, nothingOffered } from "./models.ts"
import { refusalIn } from "./network.ts"
import type { NodeAddress } from "./settings.ts"
import { FREE_MARGIN_BYTES, storageHostPath } from "./weights.ts"

export interface Check {
  readonly name: string
  /** Only a `failure` keeps the machine from working. */
  readonly status: "ok" | "note" | "warning" | "failure"
  readonly detail: string
  readonly fix?: string
}

export interface DoctorOptions {
  readonly home: string
  /** Null: the fake runtime, which needs nothing. */
  readonly runtime: { readonly dir: string; readonly server: string } | null
  /** Null: this machine has not joined a node. */
  readonly node: NodeAddress | null
  /** Before enrolling: whether this key is known to the node does not matter yet. */
  readonly joining: boolean
  /** From `checkService`. */
  readonly service?: Check | null
}

/** What launcher.sh found out about the service, which this program cannot see from its container. */
const SERVICES: Readonly<Record<string, Omit<Check, "name">>> = {
  running: { status: "ok", detail: "the worker runs, and starts with this machine" },
  none: {
    status: "note",
    detail: "not set up, so the worker runs only while you run it",
    fix: "run `schwartz-worker service install`",
  },
  stopped: {
    status: "warning",
    detail: "set up, but the worker does not run",
    fix: "run `schwartz-worker service status`, which says where its log is, or `schwartz-worker service install` to start it",
  },
  denied: {
    status: "failure",
    detail: "set up, but services of this user may not use Docker, though this terminal may",
    fix: "restart the machine (Windows: `wsl --shutdown`, then open Ubuntu again)",
  },
  "until-logout": {
    status: "warning",
    detail: "the worker runs, but only until you log out",
    fix: 'run `sudo loginctl enable-linger "$(id -un)"`',
  },
}

export const checkService = (state: string | undefined): Check | null => {
  const found = SERVICES[state ?? ""]
  return found === undefined ? null : { name: "service", ...found }
}

const GIB = 2 ** 30
const REQUEST_MS = 10_000
/** SPEC §5.6. The node refuses requests at twice this. */
const MAX_SKEW_MS = 30_000
/** What a worker itself writes: open results of up to 128 MiB, sealed next to the original. */
const MIN_FREE_BYTES = GIB

/**
 * The least Linux driver for each CUDA major version, and the one its toolkit shipped with (NVIDIA's
 * CUDA release notes: "minor version compatibility" and "corresponding driver versions"). Between
 * the two, programs run without the newer features.
 */
const DRIVERS: Readonly<Record<string, { readonly least: string; readonly shipped: string }>> = {
  12: { least: "525.60.13", shipped: "570.124.06" },
  13: { least: "580", shipped: "580" },
}

const olderThan = (version: string, than: string): boolean => {
  const [a, b] = [version, than].map((v) => v.split(".").map(Number))
  for (let i = 0; i < Math.max(a?.length ?? 0, b?.length ?? 0); i++) {
    const difference = (a?.[i] ?? 0) - (b?.[i] ?? 0)
    if (difference !== 0) return difference < 0
  }
  return false
}

export const checkDriver = (version: string, cudaMajor: string): Check => {
  const name = "driver"
  const known = DRIVERS[cudaMajor]
  if (!/^\d+(\.\d+)*$/.test(version) || known === undefined)
    return { name, status: "note", detail: `NVIDIA driver ${version}, CUDA ${cudaMajor} build` }
  if (olderThan(version, known.least))
    return {
      name,
      status: "failure",
      detail: `NVIDIA driver ${version} is too old for CUDA ${cudaMajor}`,
      fix: `install NVIDIA driver ${known.least} or newer on the host, then restart it`,
    }
  return olderThan(version, known.shipped)
    ? {
        name,
        status: "note",
        detail: `NVIDIA driver ${version} is enough for most GPUs`,
        fix: `if a model does not load, install NVIDIA driver ${known.shipped} or newer`,
      }
    : { name, status: "ok", detail: `NVIDIA driver ${version}` }
}

/** The CUDA major version a build was made for, from the CUDA library beside it, or null. */
const cudaMajorOf = (dir: string): string | null => {
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" })
  if (!files.some((f) => /libggml-cuda[^/]*\.so/.test(f))) return null
  return files.map((f) => /libcudart\.so\.(\d+)/.exec(f)?.[1]).find((v) => v !== undefined) ?? "12"
}

const sentence = (e: unknown): string => {
  const { stderr, message } = e as { stderr?: string; message?: string }
  return (stderr?.trim().split("\n").at(-1) || message || String(e)).slice(0, 300)
}

/** The runtime build, the GPUs and the driver. `backend` is null when the runtime cannot start. */
const checkRuntime = async (
  runtime: DoctorOptions["runtime"],
): Promise<{
  readonly checks: ReadonlyArray<Check>
  /** Null when it does not start, and for the fake runtime. */
  readonly ref: RuntimeRef | null
  readonly backend: string | null
}> => {
  if (runtime === null)
    return {
      checks: [{ name: "runtime", status: "note", detail: "the fake runtime: no model runs" }],
      backend: "cpu",
      ref: null,
    }
  const checks: Array<Check> = []
  let found: Awaited<ReturnType<typeof describeRuntime>>
  try {
    found = await describeRuntime(runtime.dir, runtime.server)
  } catch (e) {
    checks.push({
      name: "runtime",
      status: "failure",
      detail: `the llama.cpp build does not start: ${sentence(e)}`,
      fix: "install the worker again; if it still fails, this system is older than the build supports",
    })
    return { checks, backend: null, ref: null }
  }
  const { ref, devices } = found
  checks.push({
    name: "runtime",
    status: "ok",
    detail: `llama.cpp ${ref.version}, ${ref.backend}, build ${ref.artifactDigest}`,
  })

  const cuda = cudaMajorOf(found.root)
  let gpus = 0
  try {
    const listed = nvidiaSmi("name,memory.total")
    gpus = (listed ?? "").split("\n").filter((line) => line.trim() !== "").length
    parseGpus(listed ?? "")
    if (cuda !== null && listed !== null) {
      const version = nvidiaSmi("driver_version")?.split("\n")[0]?.trim() ?? "unknown"
      checks.push(checkDriver(version, cuda))
    }
  } catch (e) {
    checks.push({
      name: "gpu",
      status: cuda === null ? "note" : "failure",
      detail: sentence(e),
      fix: "make `nvidia-smi` work on the host first",
    })
    return { checks, backend: ref.backend, ref }
  }
  if (cuda === null)
    checks.push(
      gpus > 0
        ? {
            name: "gpu",
            status: "note",
            detail: "this machine has an NVIDIA GPU, but this build runs without it",
            fix: "to use it, install the NVIDIA driver until `nvidia-smi` works, then run `sh apps/worker/install.sh` again",
          }
        : { name: "gpu", status: "ok", detail: devices.length > 0 ? devices.join(", ") : "none" },
    )
  else if (devices.length === 0)
    checks.push({
      name: "gpu",
      status: "failure",
      detail: `the CUDA build finds no GPU${gpus > 0 ? `, but nvidia-smi lists ${gpus}` : ""}`,
      fix: "install the NVIDIA driver on the host and the NVIDIA Container Toolkit, until `docker run --rm --gpus all ubuntu nvidia-smi` lists it. To run without the GPU, install again with `sh apps/worker/install.sh cpu-x64`",
    })
  else
    checks.push(
      devices.length < gpus
        ? {
            name: "gpu",
            status: "warning",
            detail: `the runtime finds ${devices.length} of ${gpus} GPUs: ${devices.join(", ")}`,
            fix: "update the NVIDIA driver, or unset CUDA_VISIBLE_DEVICES",
          }
        : { name: "gpu", status: "ok", detail: devices.join(", ") },
    )
  return { checks, backend: ref.backend, ref }
}

const checkDisk = (home: string): Array<Check> => {
  const checks: Array<Check> = []
  const dir = join(home, "weights")
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    accessSync(dir, constants.R_OK | constants.W_OK)
    for (const file of readdirSync(dir)) accessSync(join(dir, file), constants.R_OK)
  } catch (e) {
    return [
      {
        name: "weights",
        status: "failure",
        detail: `the weights cache cannot be used: ${sentence(e)}`,
        fix: `give the worker's user read and write access to ${home}, and remove links in ${dir} whose files are gone`,
      },
    ]
  }
  const missing = [...missingWeights(home).values()]
  const wanted = missing.reduce((sum, source) => sum + (source?.size ?? 0), 0)
  checks.push(
    missing.length === 0
      ? { name: "weights", status: "ok", detail: "every chosen model's weights are here" }
      : {
          name: "weights",
          status: "note",
          detail: `${missing.length} files of chosen models are missing (${(wanted / GIB).toFixed(1)} GiB)`,
          fix: "the running worker downloads them; `schwartz-worker weights pull` does it now",
        },
  )
  const { bavail, bsize } = statfsSync(dir)
  const free = bavail * bsize
  const detail = `${(free / GIB).toFixed(1)} GiB free`
  checks.push(
    free < MIN_FREE_BYTES
      ? {
          name: "disk",
          status: "failure",
          detail,
          fix: "free some space: a worker needs 1 GiB for results, besides its models",
        }
      : free < wanted + FREE_MARGIN_BYTES
        ? {
            name: "disk",
            status: "warning",
            detail: `${detail}, not enough for the chosen models`,
            fix: "free some space or drop a model with `schwartz-worker model drop`",
          }
        : { name: "disk", status: "ok", detail },
  )
  return checks
}

/** Whether anything answers there. The answer itself does not matter. */
const reach = (url: string) =>
  HttpClient.HttpClient.pipe(
    Effect.flatMap((http) => http.get(url)),
    Effect.map((response) => response.headers["date"] ?? null),
    Effect.scoped,
    Effect.timeout(REQUEST_MS),
    Effect.result,
  )

/**
 * How far the node's clock is ahead of ours, in ms. Undefined if the node does not answer, null if
 * it does not say what time it is.
 */
export const clockSkew = Effect.fnUntraced(function* (coordinatorUrl: string) {
  const asked = Date.now()
  const reached = yield* reach(coordinatorUrl)
  if (reached._tag === "Failure") return undefined
  // To the second, and taken somewhere between the two readings of our own clock.
  const skew = Date.parse(reached.success ?? "") + 500 - (asked + Date.now()) / 2
  return Number.isNaN(skew) ? null : skew
})

/** e.g. `this machine's clock is 90 s behind the node's`. */
export const describeSkew = (skew: number): string =>
  `this machine's clock is ${Math.round(Math.abs(skew) / 1000)} s ${skew > 0 ? "behind" : "ahead of"} the node's`

export const FIX_CLOCK =
  "turn on time synchronization (Linux: `timedatectl set-ntp true`; WSL2: `wsl --shutdown` in Windows, then start it again)"

const checkNode = Effect.fnUntraced(function* (node: NodeAddress) {
  const { host } = new URL(node.coordinatorUrl)
  const skew = yield* clockSkew(node.coordinatorUrl)
  if (skew === undefined)
    return [
      {
        name: "node",
        status: "failure",
        detail: `${host} does not answer`,
        fix: "check this machine's network and that it may open HTTPS connections; if other sites work, the node may be down",
      },
    ] satisfies Array<Check>
  const checks: Array<Check> = [{ name: "node", status: "ok", detail: `${host} answers` }]
  checks.push(
    skew === null
      ? { name: "clock", status: "note", detail: "the node does not say what time it is" }
      : Math.abs(skew) > MAX_SKEW_MS
        ? {
            name: "clock",
            status: "failure",
            detail: describeSkew(skew),
            fix: FIX_CLOCK,
          }
        : { name: "clock", status: "ok", detail: "within 30 s of the node's" },
  )
  return checks
})

/** Whether the node knows this machine, and which chosen models it has no work for. */
const checkEnrollment = Effect.fnUntraced(function* (
  home: string,
  node: NodeAddress,
  backend: string,
  ref: RuntimeRef | null,
): Effect.fn.Return<Check | ReadonlyArray<Check>, never, HttpClient.HttpClient> {
  const name = "enrollment"
  const join = "run `schwartz-worker join`"
  if (!hasMachineKey(home))
    return { name, status: "note", detail: "not joined yet", fix: join } satisfies Check
  let machine: ReturnType<typeof loadMachine>
  try {
    machine = loadMachine(home, node.coordinatorPublicKey, false, backend)
  } catch (e) {
    return {
      name,
      status: "failure",
      detail: e instanceof HardwareChanged ? "the hardware or backend changed" : sentence(e),
      fix: join,
    } satisfies Check
  }
  const { worker } = yield* HttpApiClient.make(SchwartzApi, { baseUrl: node.coordinatorUrl })
  const answer = yield* worker
    .models({
      payload: signRequest(machine, "models", {
        runtimeBuilds: ref === null ? [] : [ref.artifactDigest],
      }),
    })
    .pipe(maxBodySize, Effect.timeout(REQUEST_MS), Effect.result)
  if (answer._tag === "Failure") {
    if (isOldNode(answer.failure))
      return {
        name,
        status: "failure",
        detail: oldNodeAdvice(node.coordinatorUrl),
        fix: "nothing on this machine: the node has to be updated",
      } satisfies Check
    const why = answer.failure._tag === "RequestRefused" ? answer.failure.reason : "no answer"
    return why === "unknown-key"
      ? ({
          name,
          status: "failure",
          detail: "the node does not know this machine",
          fix: join,
        } satisfies Check)
      : ({
          name,
          status: "failure",
          detail: `the node refused this machine: ${why}`,
          fix: why === "revoked-key" ? join : "try again; if it stays, ask the node's owner",
        } satisfies Check)
  }
  const enrolled = `enrolled as ${machine.workerId}`
  if (ref === null) return { name, status: "ok", detail: enrolled } satisfies Check
  const { models } = answer.success
  const offered = new Set(models.map((m) => digestOf(m.modelSpec)))
  return [
    models.length > 0
      ? { name, status: "ok", detail: enrolled }
      : {
          name,
          status: "warning",
          detail: `${enrolled}, but the node offers nothing for this machine`,
          fix: `tell the node's owner ${nothingOffered(ref)}`,
        },
    ...idleModels(home, ref, offered).map(
      (detail): Check => ({
        name: "models",
        status: "warning",
        detail,
        fix: "until then this machine gets no work for it",
      }),
    ),
  ] satisfies Array<Check>
})

export const doctor = Effect.fn("doctor")(function* (options: DoctorOptions) {
  const { home, node } = options
  const runtime = yield* Effect.promise(() => checkRuntime(options.runtime))
  const checks: Array<Check> = [...runtime.checks, ...checkDisk(home)]
  if (node === null)
    checks.push({
      name: "node",
      status: "note",
      detail: "not joined yet",
      fix: "run `schwartz-worker join`",
    })
  else {
    const reached = yield* checkNode(node)
    checks.push(...reached)
    if (!options.joining && reached.length > 1 && runtime.backend !== null)
      checks.push(...[yield* checkEnrollment(home, node, runtime.backend, runtime.ref)].flat())
  }
  // While joining it may be that of another node, and the guard lets nothing through but the new one.
  if (!options.joining && existsSync(storageHostPath(home))) {
    const origin = readFileSync(storageHostPath(home), "utf8").trim()
    const { host } = new URL(origin)
    const reached = yield* reach(origin)
    const refusal = reached._tag === "Failure" ? refusalIn(reached.failure) : null
    const nodeSilent = checks.some((c) => c.name === "node" && c.status === "failure")
    checks.push(
      reached._tag === "Success"
        ? { name: "storage", status: "ok", detail: `${host} answers` }
        : refusal === null
          ? {
              name: "storage",
              status: "failure",
              detail: `${host}, which holds inputs and results, does not answer`,
              fix: "let this machine open connections to that host too. If a line above names a private address that was refused, it says how to allow it",
            }
          : nodeSilent
            ? {
                name: "storage",
                status: "note",
                detail: `${host} was not asked: the node has to answer first`,
                fix: "make the node answer",
              }
            : {
                name: "storage",
                status: "failure",
                // It was not even tried.
                detail: `the worker does not connect to the node's storage: ${refusal.message}`,
                fix: "tell the node's owner: the storage has to be on the internet, or in the same kind of network as the node, over HTTPS",
              },
    )
  }
  if (options.service) checks.push(options.service)
  return checks
})

const MARKS = { ok: "ok     ", note: "note   ", warning: "WARNING", failure: "FAILURE" } as const

/** The report for a person. */
export const formatReport = (checks: ReadonlyArray<Check>): string =>
  checks
    .map(
      (c) =>
        `${MARKS[c.status]}  ${c.name.padEnd(10)}  ${c.detail}${c.fix === undefined ? "" : `\n${" ".repeat(21)}-> ${c.fix}`}`,
    )
    .join("\n")
