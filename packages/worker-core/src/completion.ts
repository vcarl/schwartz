/**
 * llama-server's streamed chat completion, read into an execution's fields (SPEC §6.2).
 *
 * The format is that of llama.cpp 1.1.0 (`tools/server/server-task.cpp`): one `chat.completion.chunk`
 * per `data:` line, `choices[0].logprobs.content[]` entries of `{id, logprob, top_logprobs: [{id,
 * logprob}]}`, a chunk with the finish reason, then a chunk with no choices that carries `usage`
 * and `timings`, then `[DONE]`.
 *
 * In a stream it sends a token's logprobs only on a chunk that also carries text. Tokens whose text
 * it holds back or drops (the end-of-turn token, reasoning tags, the first bytes of a character
 * split over tokens) are counted in `usage` but never reported, so `tokens` may be shorter than
 * `usage.completionTokens`.
 */
import { LIMITS } from "@schwartz/contracts"
import { Schema } from "effect"
import type { Completion } from "./runtime.ts"

/** The runtime answered, but not with a usable completion. Fails the execution. */
export class BadAnswer extends Error {}
/** The answer stopped short: the runtime died or dropped the request. */
export class Broken extends Error {}

const LINE_CHARS = 1024 * 1024
const Int = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Maybe = <S extends Schema.Constraint>(schema: S) => Schema.optional(Schema.NullOr(schema))

const decodeChunk = Schema.decodeUnknownSync(
  Schema.Struct({
    error: Maybe(Schema.Struct({ type: Maybe(Schema.String) })),
    choices: Maybe(
      Schema.Array(
        Schema.Struct({
          finish_reason: Maybe(Schema.String),
          delta: Maybe(
            Schema.Struct({
              content: Maybe(Schema.String),
              reasoning_content: Maybe(Schema.String),
            }),
          ),
          logprobs: Maybe(
            Schema.Struct({
              content: Maybe(
                Schema.Array(
                  Schema.Struct({
                    id: Int,
                    logprob: Schema.Finite,
                    top_logprobs: Schema.Array(Schema.Struct({ id: Int, logprob: Schema.Finite })),
                  }),
                ),
              ),
            }),
          ),
        }),
      ),
    ),
    usage: Maybe(
      Schema.Struct({
        prompt_tokens: Int,
        completion_tokens: Int,
        prompt_tokens_details: Maybe(Schema.Struct({ cached_tokens: Maybe(Int) })),
      }),
    ),
    timings: Maybe(
      Schema.Struct({
        prompt_per_second: Maybe(Schema.Finite),
        predicted_per_second: Maybe(Schema.Finite),
      }),
    ),
  }),
)

/** An error's type is one of llama-server's own words; its message may hold a path, so it is dropped. */
export const errorType = (type: string | null | undefined): string =>
  type && /^[a-z_]{1,64}$/.test(type) ? type : "unknown error"

const speed = (reported: number | null | undefined, tokens: number, ms: number): number | null => {
  const n = reported ?? (tokens > 0 && ms > 0 ? (tokens * 1000) / ms : null)
  return n !== null && n >= 0 && n <= LIMITS.tokensPerSecond ? n : null
}

/** The `data:` payloads of an event stream, up to `[DONE]`. Holds at most one line. */
async function* events(body: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const utf8 = new TextDecoder()
  let rest = ""
  for await (const bytes of body) {
    const lines = (rest + utf8.decode(bytes, { stream: true })).split("\n")
    rest = lines.pop() ?? ""
    if (rest.length > LINE_CHARS) throw new BadAnswer("the runtime sent an event over the limit")
    for (const line of lines) {
      if (!line.startsWith("data:")) continue
      const data = line.slice(5).trim()
      if (data === "[DONE]") return
      if (data !== "") yield data
    }
  }
}

/**
 * Reads one answer. `started` is when the request was sent (`performance.now()`), `onEvent` runs
 * for each event. Text is kept exactly as sent: nothing is trimmed.
 */
export const readCompletion = async (
  body: AsyncIterable<Uint8Array>,
  started: number,
  onEvent: () => void = () => {},
): Promise<Omit<Completion, "peakMemoryBytes">> => {
  let output = ""
  let reasoning = ""
  let rawOutput = ""
  let finish: string | null = null
  let usage: { prompt: number; cached: number | null; completion: number } | null = null
  let timings: ReturnType<typeof decodeChunk>["timings"] = null
  let first: number | null = null
  let last = started
  const ids: Array<number> = []
  const logprobs: Array<number> = []
  const top: Array<Array<readonly [number, number]>> = []

  for await (const data of events(body)) {
    onEvent()
    let chunk: ReturnType<typeof decodeChunk>
    try {
      chunk = decodeChunk(JSON.parse(data))
    } catch {
      throw new BadAnswer("the runtime sent an event in an unknown format")
    }
    if (chunk.error) throw new BadAnswer(`the runtime failed: ${errorType(chunk.error.type)}`)
    if (chunk.usage)
      usage = {
        prompt: chunk.usage.prompt_tokens,
        cached: chunk.usage.prompt_tokens_details?.cached_tokens ?? null,
        completion: chunk.usage.completion_tokens,
      }
    if (chunk.timings) timings = chunk.timings
    const choice = chunk.choices?.[0]
    if (!choice) continue
    if (choice.finish_reason) finish = choice.finish_reason
    const thought = choice.delta?.reasoning_content ?? ""
    const text = choice.delta?.content ?? ""
    const tokens = choice.logprobs?.content ?? []
    if (thought !== "" || text !== "" || tokens.length > 0) {
      last = performance.now()
      first ??= last
    }
    reasoning += thought
    output += text
    rawOutput += thought + text
    if (rawOutput.length > LIMITS.output) throw new BadAnswer("the output is over the limit")
    for (const token of tokens) {
      if (ids.length === LIMITS.tokens) throw new BadAnswer("more tokens than the limit")
      ids.push(token.id)
      logprobs.push(token.logprob)
      top.push(token.top_logprobs.slice(0, 5).map((t) => [t.id, t.logprob] as const))
    }
  }

  if (finish === null || usage === null) throw new Broken("the runtime ended its answer early")
  if (finish !== "stop" && finish !== "length")
    throw new BadAnswer("the runtime gave an unknown finish reason")
  const wait = first === null ? null : first - started
  return {
    output,
    reasoning: reasoning === "" ? null : reasoning,
    rawOutput,
    error: null,
    finishReason: finish,
    tokens: { ids, logprobs, top },
    usage: {
      promptTokens: usage.prompt,
      cachedPromptTokens: usage.cached,
      completionTokens: usage.completion,
      // llama-server does not count them apart.
      reasoningTokens: null,
    },
    timing: {
      timeToFirstTokenMs: wait,
      // Measured here where the runtime has no number, for example a prompt too short to time.
      prefillTokensPerSecond: speed(
        timings?.prompt_per_second,
        usage.prompt - (usage.cached ?? 0),
        wait ?? 0,
      ),
      decodeTokensPerSecond:
        usage.completion > 1
          ? speed(timings?.predicted_per_second, usage.completion - 1, last - (first ?? last))
          : null,
      wallTimeMs: performance.now() - started,
    },
  }
}
