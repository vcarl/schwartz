/**
 * `code-exec` scorer: runs the model's Python against a test file in the sandbox and scores 1 on
 * pass, 0 on fail. Ported from the prototype's code-exec.ts (39ace54e); submission mode waits
 * until content needs it.
 *
 * The program is the generated code, the test code, then a print of a marker. The marker is
 * random per run and only ever sent to the container, so the model's code cannot print it
 * (the prototype's fixed marker could be printed by the answer itself, then `exit(0)`).
 */
import { createHash, randomUUID } from "node:crypto"
import { Effect } from "effect"
import { extractCode } from "./extract-code.ts"
import { runSandboxed, SandboxUnavailable, TIMEOUT_EXIT } from "./sandbox.ts"
import type { PromptScore } from "./score-result.ts"

export const DEFAULT_TIMEOUT_MS = 10_000
/** SIGKILL: the memory limit, or a payload that ignored the timeout's SIGTERM. */
const KILLED_EXIT = 137
/** SPEC §5.2 boundary 3: an answer whose run fails this many times gets a `scorer_error` grade. */
export const MAX_TRIES = 5
/** Longest answer the sandbox is given; more is an ordinary 0 (the program goes over stdin). */
export const MAX_CODE_CHARS = 128 * 1024
/**
 * Failed tries per (answer, tests). The verifier keeps them in its database so that a restart or
 * a fresh `run --once` cannot reset them (SPEC §5.2 boundary 3); the default lives in memory.
 */
export interface TryStore {
  readonly get: (key: string) => Effect.Effect<number, SandboxUnavailable>
  readonly set: (key: string, tries: number) => Effect.Effect<void, SandboxUnavailable>
  readonly clear: (key: string) => Effect.Effect<void, SandboxUnavailable>
}

export const memoryTries = (): TryStore => {
  const m = new Map<string, number>()
  return {
    get: (k) => Effect.sync(() => m.get(k) ?? 0),
    set: (k, n) => Effect.sync(() => void m.set(k, n)),
    clear: (k) => Effect.sync(() => void m.delete(k)),
  }
}
const defaultTries = memoryTries()

const classifyFailure = (stdout: string, stderr: string, exitCode: number): string => {
  if (exitCode === KILLED_EXIT) return "killed: memory limit or ignored timeout"
  const lines = stderr.trim().split(/\r?\n/)
  const last = lines[lines.length - 1] ?? ""
  const truncated = last.slice(0, 120)
  if (stderr.includes("AssertionError")) return `assertion failed: ${truncated}`
  if (stderr.includes("SyntaxError")) return `syntax error: ${truncated}`
  if (stderr.includes("NameError")) return `name error: ${truncated}`
  if (truncated.length > 0) return `failed: ${truncated}`
  return `failed: ${stdout.slice(0, 120)}`
}

const zero = (details: string, failure?: "scorer_error"): PromptScore => ({
  kind: "prompt",
  score: 0,
  details,
  ...(failure === undefined ? {} : { failure }),
})

/**
 * Fails only with `SandboxUnavailable` (an outage). A sandbox fault is a `scorer_error` grade;
 * code that raises, times out or is killed is an ordinary 0.
 */
export const scoreCodeExec = (
  output: string,
  testCode: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  tries: TryStore = defaultTries,
): Effect.Effect<PromptScore, SandboxUnavailable> => {
  if (output.length > MAX_CODE_CHARS) return Effect.succeed(zero("answer too long to run"))
  const marker = `ALL_TESTS_PASSED_${randomUUID()}`
  const key = createHash("sha256").update(`${testCode}\0${timeoutMs}\0${output}`).digest("hex")
  const run = Effect.suspend(() =>
    runSandboxed({
      command: ["python3", "-"],
      stdin: `${extractCode(output)}\n\n${testCode}\nprint('${marker}')\n`,
      timeoutMs,
    }),
  )
  return run.pipe(
    // SPEC §7.2: a paused host looks like slow code, so a timeout is run once more.
    Effect.flatMap((first) => (first.exitCode === TIMEOUT_EXIT ? run : Effect.succeed(first))),
    Effect.flatMap(({ stdout, stderr, exitCode }) =>
      Effect.as(
        tries.clear(key),
        ((): PromptScore => {
          if (exitCode === TIMEOUT_EXIT) return zero(`timed out after ${timeoutMs / 1000}s`)
          return exitCode === 0 && stdout.includes(marker)
            ? { kind: "prompt", score: 1, details: "all tests passed" }
            : zero(classifyFailure(stdout, stderr, exitCode))
        })(),
      ),
    ),
    Effect.catchTag("SandboxFailed", (e) =>
      Effect.gen(function* () {
        const n = (yield* tries.get(key)) + 1
        if (n < MAX_TRIES) {
          yield* tries.set(key, n)
          return yield* new SandboxUnavailable({ reason: `try ${n}/${MAX_TRIES}: ${e.reason}` })
        }
        yield* tries.clear(key)
        return zero(`sandbox failed ${MAX_TRIES} times: ${e.reason}`, "scorer_error")
      }),
    ),
  )
}
