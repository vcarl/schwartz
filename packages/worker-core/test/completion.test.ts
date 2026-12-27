import { expect, it } from "vitest"
import { BadAnswer, Broken, readCompletion } from "../src/completion.ts"

const chunk = (choice: object | null, extra: object = {}) =>
  `data: ${JSON.stringify({ choices: choice === null ? [] : [{ index: 0, ...choice }], ...extra })}\n\n`
const token = (id: number, delta: object, top = 2) =>
  chunk({
    finish_reason: null,
    delta,
    logprobs: {
      content: [
        {
          id,
          token: "x",
          bytes: [120],
          logprob: -0.5,
          top_logprobs: Array.from({ length: top }, (_, i) => ({ id: id + i, logprob: -0.5 - i })),
        },
      ],
    },
  })
const end = (reason = "stop") =>
  chunk({ finish_reason: reason, delta: {} }) +
  chunk(null, {
    usage: {
      prompt_tokens: 12,
      completion_tokens: 4,
      prompt_tokens_details: { cached_tokens: 5 },
    },
    timings: { prompt_per_second: 700, predicted_per_second: 42 },
  })

/** The text in pieces of `size` bytes, so that characters and lines are cut anywhere. */
async function* pieces(text: string, size = 7) {
  const bytes = new TextEncoder().encode(text)
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size)
}
const read = (text: string, size?: number) => readCompletion(pieces(text, size), performance.now())

it("reads text, reasoning, token ids, logprobs, top 5, usage and timing from the stream", async () => {
  const done = await read(
    `${chunk({ finish_reason: null, delta: { role: "assistant", content: null } })}: ping\n\n${token(7, { reasoning_content: "Hm " })}${token(8, { content: " né" }, 8)}${end()}data: [DONE]\n\n`,
  )
  expect(done).toMatchObject({
    output: " né",
    reasoning: "Hm ",
    rawOutput: "Hm  né",
    error: null,
    finishReason: "stop",
    tokens: { ids: [7, 8], logprobs: [-0.5, -0.5] },
    usage: {
      promptTokens: 12,
      cachedPromptTokens: 5,
      completionTokens: 4,
      reasoningTokens: null,
    },
    timing: { prefillTokensPerSecond: 700, decodeTokensPerSecond: 42 },
  })
  expect(done.tokens.top.map((t) => t.length)).toEqual([2, 5])
  expect(done.tokens.top[0]?.[1]).toEqual([8, -1.5])
})

it("tells a broken stream from a bad answer, and repeats nothing the runtime said", async () => {
  await expect(read(token(7, { content: "a" }))).rejects.toBeInstanceOf(Broken)
  await expect(read("data: {nonsense\n\n")).rejects.toBeInstanceOf(BadAnswer)
  await expect(read(end("tool_calls"))).rejects.toBeInstanceOf(BadAnswer)
  const failed = read(
    'data: {"error":{"code":500,"type":"server_error","message":"/home/bob/x"}}\n\n',
  )
  await expect(failed).rejects.toThrow(/^the runtime failed: server_error$/)
  await expect(read(`data: ${"x".repeat(2 ** 20 + 1)}`, 65_536)).rejects.toThrow(/over the limit/)
})
