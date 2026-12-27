/**
 * llama-server's chat completion, read into an execution's fields (SPEC §6.2).
 *
 * The format is that of llama.cpp 1.1.0 (`server_task_result_cmpl_final::to_json_oaicompat_chat` in
 * `tools/server/server-task.cpp`), not streamed: a stream leaves out the end-of-turn token and
 * the reasoning tags. `choices[0].logprobs.content[]` has one `{id, bytes, logprob, top_logprobs}`
 * per token. A token that ends inside a UTF-8 character is still missing from it: the server adds
 * its bytes to the next token's and drops its id, though `usage` counts it.
 */
import { LIMITS } from "@schwartz/contracts"
import { Schema } from "effect"
import type { Completion } from "./runtime.ts"

/** The runtime answered, but not with a usable completion. Fails the execution. */
export class BadAnswer extends Error {}
/** The runtime died, dropped the request or took too long. */
export class Broken extends Error {}

const Int = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Byte = Int.check(Schema.isLessThanOrEqualTo(255))
const Maybe = <S extends Schema.Constraint>(schema: S) => Schema.optional(Schema.NullOr(schema))

const decodeAnswer = Schema.decodeUnknownSync(
  Schema.Struct({
    choices: Schema.Tuple([
      Schema.Struct({
        finish_reason: Schema.String,
        message: Schema.Struct({
          content: Maybe(Schema.String),
          reasoning_content: Maybe(Schema.String),
        }),
        /** Absent when no token was reported. */
        logprobs: Maybe(
          Schema.Struct({
            content: Schema.Array(
              Schema.Struct({
                id: Int,
                bytes: Schema.Array(Byte),
                logprob: Schema.Finite,
                top_logprobs: Schema.Array(Schema.Struct({ id: Int, logprob: Schema.Finite })),
              }),
            ),
          }),
        ),
      }),
    ]),
    usage: Schema.Struct({
      prompt_tokens: Int,
      completion_tokens: Int,
      prompt_tokens_details: Maybe(Schema.Struct({ cached_tokens: Maybe(Int) })),
    }),
    timings: Schema.Struct({
      prompt_ms: Schema.Finite,
      /** Null when there was nothing to time: JSON has no infinity. */
      prompt_per_second: Schema.NullOr(Schema.Finite),
      predicted_per_second: Schema.NullOr(Schema.Finite),
    }),
  }),
)

/** An error's type is one of llama-server's own words; its message may hold a path, so it is dropped. */
export const errorType = (type: string | null | undefined): string =>
  type && /^[a-z_]{1,64}$/.test(type) ? type : "unknown error"

/** The most a reply can need: a token with its five alternatives takes under 1 KiB as a rule. */
export const answerBytesLimit = (maxTokens: number): number =>
  Math.min(256 * 1024 * 1024, 1024 * 1024 + maxTokens * 4_096)

/** Text is kept exactly as sent: nothing is trimmed. */
export const parseCompletion = (
  reply: unknown,
  wallTimeMs: number,
): Omit<Completion, "peakMemoryBytes"> => {
  let answer: ReturnType<typeof decodeAnswer>
  try {
    answer = decodeAnswer(reply)
  } catch {
    throw new BadAnswer("the runtime answered in an unknown format")
  }
  const { choices, usage, timings } = answer
  const [{ finish_reason: finishReason, message, logprobs }] = choices
  if (finishReason !== "stop" && finishReason !== "length")
    throw new BadAnswer("the runtime gave an unknown finish reason")
  const tokens = logprobs?.content ?? []
  const output = message.content ?? ""
  const reasoning = message.reasoning_content || null
  // What the tokens spell, so before the reasoning was split off. Special tokens spell nothing.
  const rawOutput = Buffer.concat(tokens.map((t) => Uint8Array.from(t.bytes))).toString("utf8")
  if (Math.max(output.length, reasoning?.length ?? 0, rawOutput.length) > LIMITS.output)
    throw new BadAnswer("the output is over the limit")
  const completionTokens = usage.completion_tokens
  return {
    output,
    reasoning,
    rawOutput,
    error: null,
    finishReason,
    tokens: {
      ids: tokens.map((t) => t.id),
      logprobs: tokens.map((t) => t.logprob),
      top: tokens.map((t) => t.top_logprobs.slice(0, 5).map((x) => [x.id, x.logprob] as const)),
    },
    usage: {
      promptTokens: usage.prompt_tokens,
      cachedPromptTokens: usage.prompt_tokens_details?.cached_tokens ?? null,
      completionTokens,
      // llama-server does not count them apart.
      reasoningTokens: null,
    },
    timing: {
      // Nothing is streamed, so this is the server's prompt time: the first token is sampled at
      // its end. It leaves out HTTP and tokenization.
      timeToFirstTokenMs: completionTokens > 0 ? timings.prompt_ms : null,
      prefillTokensPerSecond: timings.prompt_per_second,
      decodeTokensPerSecond: completionTokens > 1 ? timings.predicted_per_second : null,
      wallTimeMs,
    },
  }
}
