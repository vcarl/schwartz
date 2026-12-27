import { digestOf } from "@schwartz/contracts"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { SANDBOX_IMAGE, SCORING_RULES_VERSION, score, scorerDigest } from "./index.ts"

const config = { kind: "exact-match", expected: "tangerine" } as const

describe("scoring rules version (SPEC §7.1)", () => {
  // Golden: if this fails you changed a digest input or a scorer's behavior; bump the version.
  it("pins the scorer digest to the rules version", () => {
    expect(SCORING_RULES_VERSION).toBe(3)
    expect(scorerDigest(config)).toBe(
      "52809a2e7196de043ee16d69d4a2e8d7055ddc641b9b8e323ad9fe0471f3c0b8",
    )
  })
  it("binds a code-exec digest to the sandbox image, an exact-match one to none", () => {
    const code = { kind: "code-exec", language: "python", testCode: "pass" } as const
    expect(scorerDigest(code)).toBe(
      digestOf({ config: code, scoringRulesVersion: 3, sandboxImageDigest: SANDBOX_IMAGE }),
    )
    expect(scorerDigest(config)).toBe(
      digestOf({ config, scoringRulesVersion: 3, sandboxImageDigest: null }),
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

describe("exact-match options", () => {
  const run = (out: string, c: Parameters<typeof score>[1]) => Effect.runSync(score(out, c))
  it("honors ignoreCase and aliases without a pattern", () => {
    const c = {
      kind: "exact-match",
      expected: "Baker",
      ignoreCase: true,
      aliases: ["the baker"],
    } as const
    expect(run(" baker ", c).score).toBe(1)
    expect(run("The Baker", c).score).toBe(1)
    expect(run("cook", c).score).toBe(0)
    expect(run("baker", { kind: "exact-match", expected: "Baker" }).score).toBe(0)
  })
  it("uses the ported scorer when there is a pattern", () => {
    const c = { kind: "exact-match", expected: "42", extract: String.raw`answer:\s*(\d+)` } as const
    expect(run("work\nanswer: 41\nanswer: 42", c).score).toBe(1)
    expect(run("no idea", c)).toMatchObject({ score: 0, failure: "no_answer" })
  })
})
