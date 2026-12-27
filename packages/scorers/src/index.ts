import { digestOf } from "@schwartz/contracts"
import type { ScorerConfig } from "@schwartz/contracts/job-file"
import { Effect } from "effect"
import type { PromptScore } from "./score-result.ts"

export { scoreExactMatch } from "./exact-match.ts"
export type { PromptScore } from "./score-result.ts"

/**
 * SPEC §7.1: bump this whenever any scorer's behavior changes. `rules.test.ts` pins the digest
 * of a fixed config, so a change without a bump fails the build.
 */
export const SCORING_RULES_VERSION = 2

/** SPEC §7.1: digest of {scorer config, scoring rules version, sandbox image digest}. M0 has no sandbox. */
export const scorerDigest = (config: ScorerConfig): string =>
  digestOf({ config, scoringRulesVersion: SCORING_RULES_VERSION, sandboxImageDigest: null })

/**
 * M0's exact-match config names no pattern, so the trimmed output is compared with the trimmed
 * expected answer as is. (The ported scorer strips commas from what it extracts, which would
 * misgrade answers that contain them.)
 */
export const score = (output: string, config: ScorerConfig): Effect.Effect<PromptScore> =>
  Effect.sync(() => {
    const got = output.trim()
    const want = config.expected.trim()
    return got === want
      ? { kind: "prompt", score: 1, details: `correct: ${got}` }
      : { kind: "prompt", score: 0, details: `expected ${want}, got ${got}` }
  })
