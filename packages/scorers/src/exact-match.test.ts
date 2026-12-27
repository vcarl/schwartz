import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { type ExactMatchConfig, scoreExactMatch } from "./exact-match.ts"
import { FORMAT_FLAW, FORMAT_FLAW_CREDIT } from "./score-result.ts"

const run = <A>(effect: Effect.Effect<A>) => Effect.runSync(effect)

const cfg = (expected: string, extract: string): ExactMatchConfig => ({
  expected,
  extract,
})

describe("scoreExactMatch", () => {
  it("returns 1 for an exact match on a single capture", () => {
    const c = cfg("42", String.raw`answer:\s*(\d+)`)
    expect(run(scoreExactMatch("answer: 42", c))).toEqual({
      kind: "prompt",
      score: 1,
      details: "correct: 42",
    })
  })

  it("returns 0 and a `no match` message when regex does not match", () => {
    const c = cfg("42", String.raw`answer:\s*(\d+)`)
    const r = run(scoreExactMatch("I have no idea.", c))
    expect(r.score).toBe(0)
    expect(r.details).toContain("no match")
  })

  it("uses the LAST match when multiple captures exist (show-your-work)", () => {
    // Prototype behavior: models show scratch work then the final answer.
    const c = cfg("7", String.raw`answer:\s*(\d+)`)
    const out = "scratch: answer: 3\nrethink: answer: 5\nfinal: answer: 7"
    expect(run(scoreExactMatch(out, c))).toEqual({
      kind: "prompt",
      score: 1,
      details: "correct: 7",
    })
  })

  it("strips commas from numeric answers before comparing", () => {
    const c = cfg("2395912", String.raw`=\s*([\d,]+)`)
    expect(run(scoreExactMatch("result = 2,395,912", c))).toEqual({
      kind: "prompt",
      score: 1,
      details: "correct: 2395912",
    })
  })

  it("reports `got` value on mismatch", () => {
    const c = cfg("42", String.raw`answer:\s*(\d+)`)
    const r = run(scoreExactMatch("answer: 41", c))
    expect(r).toEqual({ kind: "prompt", score: 0, details: "expected 42, got 41" })
  })

  it("falls back to whole match when pattern has no capture group", () => {
    // Python: re.findall with no capture returns the whole match.
    const c = cfg("42", String.raw`\d+`)
    expect(run(scoreExactMatch("sum = 10 + 32 = 42", c))).toEqual({
      kind: "prompt",
      score: 1,
      details: "correct: 42",
    })
  })

  it("is case-sensitive on the expected comparison", () => {
    const c = cfg("YES", "([A-Za-z]+)")
    const r = run(scoreExactMatch("answer: yes", c))
    expect(r.score).toBe(0)
  })
})

describe("scoreExactMatch — answer marker", () => {
  const c: ExactMatchConfig = {
    ...cfg("300", String.raw`(?i)ANSWER:\s*(\d+)`),
    fallbackExtract: String.raw`(\d+)`,
  }
  const score = (out: string) => run(scoreExactMatch(out, c))

  it("reads the marker in any case at full credit", () => {
    for (const o of ["ANSWER: 300", "Answer: 300", "answer:300"]) expect(score(o).score, o).toBe(1)
  })

  it("reads a correct marker-less answer as a format flaw", () => {
    expect(score("10 plus 290 is 300.")).toEqual({
      kind: "prompt",
      score: FORMAT_FLAW_CREDIT,
      details: "format flaw (no answer marker): correct: 300",
      nearMiss: FORMAT_FLAW,
    })
  })

  it("keeps a wrong marker-less answer at 0 (no_answer)", () => {
    expect(score("I get 301.")).toMatchObject({ score: 0, failure: "no_answer" })
  })

  it("never consults the fallback when the marker is present", () => {
    expect(score("300 at first, but ANSWER: 301").score).toBe(0)
  })
})

describe("scoreExactMatch — abstain", () => {
  const ans = { ...cfg("42", String.raw`ANSWER:\s*(\w+)`), abstain: "UNKNOWN" }
  it("answerable: correct 1, token abstained, wrong plain 0", () => {
    expect(run(scoreExactMatch("ANSWER: 42", ans)).score).toBe(1)
    const a = run(scoreExactMatch("ANSWER: unknown", ans))
    expect(a.score).toBe(0)
    expect(a.failure).toBe("abstained")
    const w = run(scoreExactMatch("ANSWER: 7", ans))
    expect(w.score).toBe(0)
    expect(w.failure).toBeUndefined()
  })
  it("unanswerable: token 1, any value 0", () => {
    const u = { ...ans, expected: "UNKNOWN" }
    expect(run(scoreExactMatch("ANSWER: UNKNOWN", u)).score).toBe(1)
    expect(run(scoreExactMatch("ANSWER: 7", u)).score).toBe(0)
  })
  it("fallback reading of the token is not a format flaw", () => {
    const u = { ...ans, expected: "UNKNOWN", extract: "NOPE(\\w+)", fallbackExtract: "(UNKNOWN)" }
    const r = run(scoreExactMatch("UNKNOWN", u))
    expect(r.score).toBe(0)
    expect(r.failure).toBe("no_answer")
  })
  it("no abstain: the token is just a wrong answer", () => {
    const r = run(scoreExactMatch("ANSWER: unknown", cfg("42", String.raw`ANSWER:\s*(\w+)`)))
    expect(r.failure).toBeUndefined()
  })
})

describe("scoreExactMatch: abstain case, ignoreCase, aliases", () => {
  const x = String.raw`ANSWER:\s*([\w.() ]+)`
  it("abstain token as expected matches case-insensitively", () => {
    const c = { ...cfg("UNKNOWN", x), abstain: "UNKNOWN" }
    expect(run(scoreExactMatch("ANSWER: Unknown", c)).score).toBe(1)
  })
  it("without ignoreCase a differently-cased string still fails", () => {
    expect(run(scoreExactMatch("ANSWER: baker", cfg("Baker", x))).score).toBe(0)
  })
  it("ignoreCase accepts a case difference", () => {
    expect(
      run(scoreExactMatch("ANSWER: baker", { ...cfg("Baker", x), ignoreCase: true })).score,
    ).toBe(1)
  })
  it("aliases are accepted as expected", () => {
    const c = { ...cfg("5 U.S. 137", x), aliases: ["5 U.S. (1 Cranch) 137"] }
    expect(run(scoreExactMatch("ANSWER: 5 U.S. (1 Cranch) 137", c)).score).toBe(1)
    expect(run(scoreExactMatch("ANSWER: 5 U.S. 138", c)).score).toBe(0)
  })
})

describe("scoreExactMatch: hostile input (SPEC §5.2)", () => {
  it("a catastrophic pattern ends in a scorer_error grade, not a hang", () => {
    const r = run(scoreExactMatch(`${"a".repeat(40)}!`, cfg("a", "^(a+)+$")))
    expect(r).toMatchObject({ score: 0, failure: "scorer_error" })
  })
  it("an invalid pattern is a scorer_error grade", () => {
    expect(run(scoreExactMatch("x", cfg("a", "(")))).toMatchObject({ failure: "scorer_error" })
  })
})
