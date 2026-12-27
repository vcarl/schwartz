import { expect, it } from "vitest"
import { BadAnswer, parseCompletion } from "../src/completion.ts"

const token = (id: number, text: string, top = 2) => ({
  id,
  token: text,
  bytes: [...Buffer.from(text)],
  logprob: -0.5,
  top_logprobs: Array.from({ length: top }, (_, i) => ({ id: id + i, logprob: -0.5 - i })),
})
const answer = (choice: object = {}) => ({
  object: "chat.completion",
  choices: [
    {
      index: 0,
      finish_reason: "stop",
      message: { role: "assistant", content: " né", reasoning_content: "Hm " },
      logprobs: {
        content: [
          token(1, "<t>"),
          token(7, "Hm "),
          token(2, "</t>"),
          token(8, " né", 8),
          token(3, ""),
        ],
      },
      ...choice,
    },
  ],
  usage: {
    prompt_tokens: 12,
    completion_tokens: 6,
    prompt_tokens_details: { cached_tokens: 5 },
  },
  timings: { prompt_ms: 10, prompt_per_second: 700, predicted_per_second: 42 },
})

it("reads text, reasoning, token ids, logprobs, top 5, usage and timing", () => {
  const done = parseCompletion(answer(), 99)
  expect(done).toMatchObject({
    output: " né",
    reasoning: "Hm ",
    rawOutput: "<t>Hm </t> né",
    error: null,
    finishReason: "stop",
    tokens: { ids: [1, 7, 2, 8, 3], logprobs: [-0.5, -0.5, -0.5, -0.5, -0.5] },
    usage: {
      promptTokens: 12,
      cachedPromptTokens: 5,
      completionTokens: 6,
      reasoningTokens: null,
    },
    timing: {
      timeToFirstTokenMs: 10,
      prefillTokensPerSecond: 700,
      decodeTokensPerSecond: 42,
      wallTimeMs: 99,
    },
  })
  expect(done.tokens.top.map((t) => t.length)).toEqual([2, 2, 2, 5, 2])
  expect(done.tokens.top[1]?.[1]).toEqual([8, -1.5])
})

it("fails an answer it cannot use, and repeats nothing the runtime said", () => {
  for (const bad of [
    null,
    { error: { message: "/home/bob/x" } },
    { ...answer(), usage: undefined },
    { ...answer(), timings: undefined },
    answer({ finish_reason: "tool_calls" }),
    answer({ logprobs: { content: [{ ...token(1, "a"), id: -1 }] } }),
    answer({ message: { content: "x".repeat(2 ** 20 + 1) } }),
  ]) {
    expect(() => parseCompletion(bad, 1)).toThrow(BadAnswer)
    expect(() => parseCompletion(bad, 1)).not.toThrow(/bob/)
  }
})
