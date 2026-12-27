import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { SCORING_RULES_VERSION, score, scorerDigest } from "./index.ts"

const config = { kind: "exact-match", expected: "tangerine" } as const

describe("scoring rules version (SPEC §7.1)", () => {
  // Golden: if this fails you changed a digest input or a scorer's behavior; bump the version.
  it("pins the scorer digest to the rules version", () => {
    expect(SCORING_RULES_VERSION).toBe(1)
    expect(scorerDigest(config)).toBe(
      "4885e38c6cc395b80d788e9caa31dd8309ff467ba199edd322b71f336712f24e",
    )
  })
  it("a different config has a different digest", () => {
    expect(scorerDigest({ ...config, expected: "4" })).not.toBe(scorerDigest(config))
  })
})

describe("score", () => {
  const run = (out: string) => Effect.runSync(score(out, config))
  it("grades the whole trimmed output", () => {
    expect(run(" tangerine\n").score).toBe(1)
    expect(run("I do not know").score).toBe(0)
    expect(run("").score).toBe(0)
  })
})
