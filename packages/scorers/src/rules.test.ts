import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { SCORING_RULES_VERSION, score, scorerDigest } from "./index.ts"

const config = { kind: "exact-match", expected: "tangerine" } as const

describe("scoring rules version (SPEC §7.1)", () => {
  // Golden: if this fails you changed a digest input or a scorer's behavior; bump the version.
  it("pins the scorer digest to the rules version", () => {
    expect(SCORING_RULES_VERSION).toBe(2)
    expect(scorerDigest(config)).toBe(
      "ee0782bca597b66561261dd9bf475ca5dec2ee2a857215a6308b373adf539b5d",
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
