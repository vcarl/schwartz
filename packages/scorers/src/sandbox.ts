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

/** Docker is not usable (no binary, daemon down, image missing): an outage, so nothing is graded. */
export class SandboxUnavailable extends Data.TaggedError("SandboxUnavailable")<{
  readonly reason: string
}> {}
/** The container ran and then misbehaved (never exited): a `scorer_error` grade (SPEC §5.2). */
export class SandboxFault extends Data.TaggedError("SandboxFault")<{
  readonly reason: string
}> {}

/** Printed to stderr by the container before the payload runs; its absence means the runner never started. */
const STARTED = "__SANDBOX_STARTED__"
/** Host-side backstop beyond the in-container timeout (container start, docker CLI hangs). */
const HOST_GRACE_MS = 5_000
/** Per-stream capture cap; the rest is drained and dropped. */
const OUTPUT_CAP_BYTES = 1 << 20
/** GNU `timeout` exit status when it terminated the payload. */
export const TIMEOUT_EXIT = 124

/**
 * `docker` argv. The payload runs under `timeout -k 1 <sec>` (SIGTERM, then SIGKILL a second
 * later): exit 124 is a timeout; 137 is a kill (memory limit, or a payload that ignored SIGTERM).
 */
export const sandboxArgs = (
  name: string,
  timeoutSec: number,
  command: readonly string[],
): string[] => [
  "run",
  "--rm",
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

/** What `docker run` did: exit code (null when the host gave up and killed it) and capped output. */
const dockerRun = (args: string[], stdin: string, hostTimeoutMs: number) =>
  new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
    const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] })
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
    const timer = setTimeout(() => child.kill("SIGKILL"), hostTimeoutMs)
    child.on("error", (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ stdout: text("stdout"), stderr: text("stderr"), code })
    })
    child.stdin.on("error", () => {}) // the payload may exit without reading it all
    child.stdin.end(stdin)
  })

const removeContainer = (name: string) =>
  Effect.promise(
    () => new Promise<void>((done) => execFile("docker", ["rm", "-f", name], () => done())),
  ).pipe(Effect.timeout(30_000), Effect.ignore)

/**
 * Run `command` in the sandbox with `stdin` fed to it. The container is force-removed unless it
 * exited by itself (interrupt, host timeout). Fails `SandboxUnavailable` when the container never
 * started, `SandboxFault` when it started and then gave no exit within a grace period.
 */
export const runSandboxed = (opts: {
  readonly command: readonly string[]
  readonly stdin: string
  readonly timeoutMs: number
}): Effect.Effect<SandboxResult, SandboxUnavailable | SandboxFault> => {
  const name = `schwartz-scorer-${randomUUID()}`
  const hostMs = opts.timeoutMs + HOST_GRACE_MS
  return Effect.tryPromise({
    try: () =>
      dockerRun(sandboxArgs(name, opts.timeoutMs / 1000, opts.command), opts.stdin, hostMs),
    catch: (e) => new SandboxUnavailable({ reason: String(e) }), // no docker binary
  }).pipe(
    Effect.flatMap((raw): Effect.Effect<SandboxResult, SandboxUnavailable | SandboxFault> => {
      if (!raw.stderr.startsWith(`${STARTED}\n`))
        return Effect.fail(
          new SandboxUnavailable({ reason: `exit ${raw.code}: ${raw.stderr.slice(0, 300)}` }),
        )
      if (raw.code === null)
        return Effect.fail(new SandboxFault({ reason: `no exit within ${hostMs}ms` }))
      return Effect.succeed({
        stdout: raw.stdout,
        stderr: raw.stderr.slice(STARTED.length + 1),
        exitCode: raw.code,
      })
    }),
    Effect.onExit((exit) => (exit._tag === "Success" ? Effect.void : removeContainer(name))),
  )
}
