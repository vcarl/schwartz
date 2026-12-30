import { digestOf } from "@schwartz/contracts"
import type { ScorerConfig } from "@schwartz/contracts/job-file"
import { Effect } from "effect"
import { scoreCodeExec, type TryStore } from "./code-exec.ts"
import { scoreExactMatch } from "./exact-match.ts"
import { SANDBOX_IMAGE, type SandboxUnavailable } from "./sandbox.ts"
import type { PromptScore } from "./score-result.ts"

export type { TryStore } from "./code-exec.ts"
export { scoreExactMatch } from "./exact-match.ts"
export { pullSandboxImage, removeLeftovers, SANDBOX_IMAGE, SandboxUnavailable } from "./sandbox.ts"
export type { PromptScore } from "./score-result.ts"

/**
 * SPEC §7.1: bump this whenever any scorer's behavior changes. `rules.test.ts` pins the digest
 * of a fixed config, so a change without a bump fails the build.
 */
export const SCORING_RULES_VERSION = 4

/** SPEC §7.1: digest of {scorer config, scoring rules version, sandbox image digest}. */
export const scorerDigest = (config: ScorerConfig): string =>
  digestOf({
    config,
    scoringRulesVersion: SCORING_RULES_VERSION,
    sandboxImageDigest: config.kind === "code-exec" ? SANDBOX_IMAGE : null,
  })

/**
 * Without `extract`, the trimmed output is compared with the trimmed expected answer as is (the
 * ported scorer strips commas from what it extracts, which would misgrade answers that contain
 * them). Fails only with `SandboxUnavailable`: the caller must wait and retry, not grade.
 */
export const score = (
  output: string,
  config: ScorerConfig,
  tries?: TryStore,
): Effect.Effect<PromptScore, SandboxUnavailable> => {
  if (config.kind === "code-exec")
    return scoreCodeExec(output, config.testCode, config.timeoutMs, tries)
  if (config.extract !== undefined)
    return scoreExactMatch(output, {
      expected: config.expected,
      extract: config.extract,
      ...(config.ignoreCase === undefined ? {} : { ignoreCase: config.ignoreCase }),
      ...(config.aliases === undefined ? {} : { aliases: config.aliases }),
    })
  return Effect.sync(() => {
    const got = output.trim()
    const norm =
      config.ignoreCase === true ? (t: string) => t.trim().toLowerCase() : (t: string) => t.trim()
    const ok = [config.expected, ...(config.aliases ?? [])].some((e) => norm(e) === norm(got))
    return ok
      ? { kind: "prompt", score: 1, details: `correct: ${got}` }
      : { kind: "prompt", score: 0, details: `expected ${config.expected.trim()}, got ${got}` }
  })
}
