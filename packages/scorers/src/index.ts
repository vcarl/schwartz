import { digestOf } from "@schwartz/contracts"
import type { ScorerConfig } from "@schwartz/contracts/job-file"
import type { Effect } from "effect"
import { scoreExactMatch } from "./exact-match.ts"
import type { PromptScore } from "./score-result.ts"

export { scoreExactMatch } from "./exact-match.ts"
export type { PromptScore } from "./score-result.ts"

/**
 * SPEC §7.1: bump this whenever any scorer's behavior changes. `rules.test.ts` pins the digest
 * of a fixed config, so a change without a bump fails the build.
 */
export const SCORING_RULES_VERSION = 1

/** SPEC §7.1: digest of {scorer config, scoring rules version, sandbox image digest}. M0 has no sandbox. */
export const scorerDigest = (config: ScorerConfig): string =>
  digestOf({ config, scoringRulesVersion: SCORING_RULES_VERSION, sandboxImageDigest: null })

/** M0's exact-match config names no pattern: the whole trimmed output is the answer. */
const WHOLE_OUTPUT = String.raw`^([\s\S]*)$`

export const score = (output: string, config: ScorerConfig): Effect.Effect<PromptScore> =>
  scoreExactMatch(output.trim(), { expected: config.expected, extract: WHOLE_OUTPUT })
