/**
 * Isolated runner for code scorers (SPEC §5.2 boundary 3). Model output runs in a throwaway
 * Docker container, never on the host: no network, read-only root, non-root, no capabilities,
 * memory / CPU / pids / wall-time limits. There is no host fallback.
 * Ported from the prototype's sandbox.ts (39ace54e), on node:child_process instead of @effect/platform.
 */
import { execFile, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { Data, Effect } from "effect"

/** `python:3.9-slim` (multi-arch index digest). 3.9 matches the interpreter that graded the archive. */
export const SANDBOX_IMAGE =
  "python@sha256:2d97f6910b16bd338d3060f261f53f144965f755599aab1acda1e13cf1731b1b"

/** The container runtime cannot be reached at all (no binary, daemon down): an outage, not a try. */
export class SandboxUnavailable extends Data.TaggedError("SandboxUnavailable")<{
  readonly reason: string
}> {}
/**
 * The daemon answers, but this run's end was not confirmed (create or start failed, no exit
 * within the grace period, the container vanished). Retried; after `MAX_TRIES` the caller writes
 * a `scorer_error` grade (SPEC §5.2 boundary 3).
 */
export class SandboxFailed extends Data.TaggedError("SandboxFailed")<{
  readonly reason: string
}> {}

/** Printed to stderr by the container before the payload runs; its absence means the runner never started. */
const STARTED = "__SANDBOX_STARTED__"
/** Host-side backstop beyond the in-container timeout (container start, docker CLI hangs). */
const HOST_GRACE_MS = 5_000
/** From creating the container until the payload prints its marker: a cold start. */
const START_MS = 60_000
/** The in-container timer starts just before our marker read; allow for that. */
const LIMIT_SLACK_MS = 300
const NAME_PREFIX = "schwartz-scorer-"
/** Per-stream capture cap; the rest is drained and dropped. */
const OUTPUT_CAP_BYTES = 1 << 20
/** GNU `timeout` exit status when it terminated the payload. */
export const TIMEOUT_EXIT = 124

/**
 * `docker` argv. The payload runs under `timeout -k 1 <sec>` (SIGTERM, then SIGKILL a second
 * later): exit 124 is a timeout; 137 is a kill (memory limit, or a payload that ignored SIGTERM).
 */
export const createArgs = (
  name: string,
  timeoutSec: number,
  command: readonly string[],
): string[] => [
  "create",
  // A pull takes as long as it takes, and is not part of a run: see `pullSandboxImage`.
  "--pull",
  "never",
  "-i",
  "--name",
  name,
  "--network",
  "none",
  "--read-only",
  "--tmpfs",
  "/tmp:rw,size=16m",
  "--memory",
  "256m",
  "--memory-swap",
  "256m",
  "--cpus",
  "1",
  "--pids-limit",
  "64",
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges",
  "--user",
  "65534:65534",
  SANDBOX_IMAGE,
  "sh",
  "-c",
  `echo ${STARTED} >&2; exec timeout -k 1 "$0" "$@"`,
  String(timeoutSec),
  ...command,
]

export interface SandboxResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

const docker = (args: string[], timeoutMs: number, signal?: AbortSignal) =>
  new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) =>
    execFile(
      "docker",
      args,
      { signal, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: OUTPUT_CAP_BYTES },
      (error, stdout, stderr) => {
        if (error && (error as NodeJS.ErrnoException).code === "ENOENT") reject(error)
        else
          resolve({
            stdout,
            stderr,
            code: error ? (((error as { code?: unknown }).code as number) ?? null) : 0,
          })
      },
    ),
  )

interface Attached {
  readonly stdout: string
  readonly stderr: string
  /** The `docker start -a` client's exit status; null when it was killed. */
  readonly clientCode: number | null
  /** The payload printed its start marker: its code began to run. */
  readonly started: boolean
  readonly ranMs: number
}

/** `docker start -a -i`: feeds stdin, caps output, and kills the client past the run's limit. */
const attach = (name: string, stdin: string, runMs: number) =>
  new Promise<Attached>((resolve, reject) => {
    const child = spawn("docker", ["start", "-a", "-i", name], { stdio: ["pipe", "pipe", "pipe"] })
    const out: Record<"stdout" | "stderr", Buffer[]> = { stdout: [], stderr: [] }
    const size = { stdout: 0, stderr: 0 }
    for (const stream of ["stdout", "stderr"] as const)
      child[stream].on("data", (c: Buffer) => {
        if (size[stream] < OUTPUT_CAP_BYTES) {
          out[stream].push(c)
          size[stream] += c.length
        }
      })
    const text = (stream: "stdout" | "stderr") => Buffer.concat(out[stream]).toString("utf8")
    // The generous limit covers container start; the run's own clock starts at the marker.
    let timer = setTimeout(() => child.kill("SIGKILL"), START_MS)
    let started = false
    let startedAt = 0
    child.stderr.on("data", () => {
      if (started || !text("stderr").includes(`${STARTED}\n`)) return
      started = true
      startedAt = Date.now()
      clearTimeout(timer)
      timer = setTimeout(() => child.kill("SIGKILL"), runMs)
    })
    child.on("error", (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      const stderr = text("stderr")
      resolve({
        stdout: text("stdout"),
        stderr,
        clientCode: code,
        started: stderr.includes(`${STARTED}\n`),
        ranMs: started ? Date.now() - startedAt : 0,
      })
    })
    child.stdin.on("error", () => {}) // the payload may exit without reading it all
    child.stdin.end(stdin)
  })

const removeContainer = (name: string) =>
  Effect.promise(() => docker(["rm", "-f", name], 30_000).catch(() => undefined)).pipe(
    Effect.ignore,
  )

/** Does the daemon answer at all? */
const daemonUp = () =>
  docker(["version", "--format", "{{.Server.Version}}"], 10_000).then(
    (r) => r.code === 0,
    () => false,
  )

/** Gets the sandbox's image if this machine lacks it, however long that takes. */
export const pullSandboxImage = Effect.tryPromise({
  try: async (signal) => {
    if ((await docker(["image", "inspect", SANDBOX_IMAGE], 30_000, signal)).code === 0) return
    const { code, stderr } = await docker(["pull", "--quiet", SANDBOX_IMAGE], 0, signal)
    if (code !== 0) throw new Error(stderr.trim().split("\n").at(-1))
  },
  catch: (e) => new SandboxUnavailable({ reason: e instanceof Error ? e.message : String(e) }),
})

interface State {
  Status: string
  Running: boolean
  ExitCode: number
  OOMKilled: boolean
}

/**
 * Run `command` in the sandbox with `stdin` fed to it. The container is created, started and
 * inspected, and always removed afterwards. A result is returned only when `docker inspect`
 * says the container exited: its exit code and OOM flag, not the client's, decide how it ended.
 */
export const runSandboxed = (opts: {
  readonly command: readonly string[]
  readonly stdin: string
  readonly timeoutMs: number
}): Effect.Effect<SandboxResult, SandboxUnavailable | SandboxFailed> => {
  const name = `${NAME_PREFIX}${process.pid}-${randomUUID()}`
  // Before the payload's code starts, a failure is an outage and never counts against the answer;
  // after, it is a try (SPEC §5.2 boundary 3). A daemon that has gone away is an outage either way.
  const failed = (reason: string, started: boolean) =>
    Effect.promise(daemonUp).pipe(
      Effect.flatMap((up) =>
        Effect.fail(
          up && started ? new SandboxFailed({ reason }) : new SandboxUnavailable({ reason }),
        ),
      ),
    )
  return Effect.gen(function* () {
    const created = yield* Effect.tryPromise({
      try: () => docker(createArgs(name, opts.timeoutMs / 1000, opts.command), START_MS),
      catch: (e) => new SandboxUnavailable({ reason: String(e) }), // no docker binary
    })
    if (created.code !== 0) return yield* failed(`create: ${created.stderr.slice(0, 300)}`, false)
    const ran = yield* Effect.tryPromise({
      try: () => attach(name, opts.stdin, opts.timeoutMs + HOST_GRACE_MS),
      catch: (e) => new SandboxUnavailable({ reason: String(e) }),
    })
    const inspected = yield* Effect.tryPromise({
      try: () => docker(["inspect", "--format", "{{json .State}}", name], 30_000),
      catch: (e) => new SandboxUnavailable({ reason: String(e) }),
    })
    const state = (() => {
      try {
        return JSON.parse(inspected.stdout) as State
      } catch {
        return undefined
      }
    })()
    if (!ran.started)
      return yield* failed(`the code never started: ${ran.stderr.slice(0, 200)}`, false)
    if (inspected.code !== 0 || state === undefined || state.Status !== "exited" || state.Running)
      return yield* failed(
        `not confirmed finished: ${inspected.stderr.slice(0, 200)} ${state?.Status ?? ""}`,
        true,
      )
    // The output is whole only if the client saw the container's own exit.
    if (ran.clientCode !== state.ExitCode)
      return yield* failed(`client exit ${ran.clientCode}, container exit ${state.ExitCode}`, true)
    // A signal death that is neither the memory limit nor the time limit came from outside
    // (docker stop, a daemon restart) or from the answer killing itself: not a verdict.
    const signalled = state.ExitCode === 137 || state.ExitCode === 143
    if (signalled && !state.OOMKilled && ran.ranMs < opts.timeoutMs - LIMIT_SLACK_MS)
      return yield* failed(`killed by a signal after ${ran.ranMs} ms`, true)
    // A docker warning may precede the marker; everything before it is not the payload's.
    const at = ran.stderr.indexOf(`${STARTED}\n`)
    return {
      stdout: ran.stdout,
      stderr: ran.stderr.slice(at + STARTED.length + 1),
      exitCode: state.OOMKilled ? 137 : state.ExitCode,
    }
  }).pipe(Effect.ensuring(removeContainer(name)))
}

/**
 * Removes `schwartz-scorer-*` containers left by a verifier that crashed. The pid is in the
 * name, so one belonging to a live process is left alone.
 * ponytail: pids are per host and get reused; a second host on one daemon needs a lease instead.
 */
export const removeLeftovers = Effect.promise(async () => {
  const listed = await docker(
    ["ps", "-a", "--filter", `name=${NAME_PREFIX}`, "--format", "{{.Names}}"],
    30_000,
  )
  for (const name of listed.stdout.split("\n")) {
    const pid = Number(new RegExp(`^${NAME_PREFIX}(\\d+)-`).exec(name)?.[1])
    if (!Number.isInteger(pid)) continue
    try {
      process.kill(pid, 0)
    } catch (e) {
      // EPERM: alive, under another user.
      if ((e as NodeJS.ErrnoException).code === "ESRCH") await docker(["rm", "-f", name], 30_000)
    }
  }
})
