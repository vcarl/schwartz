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
 * Failed tries per (answer, tests). In memory: a restart starts counting again.
 * ponytail: unbounded in an endless outage of one answer; clear on success or give-up.
 */
const tries = new Map<string, number>()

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
): Effect.Effect<PromptScore, SandboxUnavailable> => {
  if (output.length > MAX_CODE_CHARS) return Effect.succeed(zero("answer too long to run"))
  const marker = `ALL_TESTS_PASSED_${randomUUID()}`
  const key = createHash("sha256").update(`${testCode}\0${timeoutMs}\0${output}`).digest("hex")
  return runSandboxed({
    command: ["python3", "-"],
    stdin: `${extractCode(output)}\n\n${testCode}\nprint('${marker}')\n`,
    timeoutMs,
  }).pipe(
    Effect.map(({ stdout, stderr, exitCode }): PromptScore => {
      tries.delete(key)
      if (exitCode === TIMEOUT_EXIT) return zero(`timed out after ${timeoutMs / 1000}s`)
      return exitCode === 0 && stdout.includes(marker)
        ? { kind: "prompt", score: 1, details: "all tests passed" }
        : zero(classifyFailure(stdout, stderr, exitCode))
    }),
    Effect.catchTag("SandboxFailed", (e) => {
      const n = (tries.get(key) ?? 0) + 1
      if (n < MAX_TRIES) {
        tries.set(key, n)
        return Effect.fail(new SandboxUnavailable({ reason: `try ${n}/${MAX_TRIES}: ${e.reason}` }))
      }
      tries.delete(key)
      return Effect.succeed(zero(`sandbox failed ${MAX_TRIES} times: ${e.reason}`, "scorer_error"))
    }),
  )
}
