/**
 * `code-exec` scorer: runs the model's Python against a test file in the sandbox and scores 1 on
 * pass, 0 on fail. Ported from the prototype's code-exec.ts (39ace54e); submission mode waits
 * until content needs it.
 *
 * The program is the generated code, the test code, then a print of a marker. The marker is
 * random per run and only ever sent to the container, so the model's code cannot print it
 * (the prototype's fixed marker could be printed by the answer itself, then `exit(0)`).
 */
import { randomUUID } from "node:crypto"
import { Effect } from "effect"
import { extractCode } from "./extract-code.ts"
import { runSandboxed, type SandboxUnavailable, TIMEOUT_EXIT } from "./sandbox.ts"
import type { PromptScore } from "./score-result.ts"

export const DEFAULT_TIMEOUT_MS = 10_000
/** SIGKILL: the memory limit, or a payload that ignored the timeout's SIGTERM. */
const KILLED_EXIT = 137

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
  const marker = `ALL_TESTS_PASSED_${randomUUID()}`
  return runSandboxed({
    command: ["python3", "-"],
    stdin: `${extractCode(output)}\n\n${testCode}\nprint('${marker}')\n`,
    timeoutMs,
  }).pipe(
    Effect.map(({ stdout, stderr, exitCode }): PromptScore => {
      if (exitCode === TIMEOUT_EXIT) return zero(`timed out after ${timeoutMs / 1000}s`)
      return exitCode === 0 && stdout.includes(marker)
        ? { kind: "prompt", score: 1, details: "all tests passed" }
        : zero(classifyFailure(stdout, stderr, exitCode))
    }),
    Effect.catchTag("SandboxFault", (e) =>
      Effect.succeed(zero(`sandbox fault: ${e.reason}`, "scorer_error")),
    ),
  )
}
