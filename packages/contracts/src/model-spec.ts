/** Model specs, input blobs, and the request both sides build from them (SPEC §5.6). */
import { Schema } from "effect"
import { canonicalBytes, digestBytes } from "./canonical.ts"
import {
  Count,
  Digest,
  DigestList,
  Label,
  ListOf,
  NonNegative,
  PositiveInt,
  Text,
} from "./primitives.ts"

const Probability = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))

/** No credentials: a model spec is public. */
const HttpsUrl = Schema.String.check(
  Schema.isMaxLength(2_048),
  Schema.isPattern(/^https:\/\/[!-~]+$/),
  Schema.makeFilter((s) => {
    const url = URL.parse(s)
    return (url !== null && url.username === "" && url.password === "") || "Expected an HTTPS URL"
  }),
)

export const ModelSpec = Schema.Struct({
  kind: Schema.Literal("model-spec"),
  /** Sent as `model` in every request. */
  name: Label(128),
  weightsDigests: DigestList(64),
  /** Where to download weights files that are not on disk (SPEC §5.4). May be empty. */
  weightsSources: ListOf(Schema.Struct({ digest: Digest, size: PositiveInt, url: HttpsUrl }), 64),
  runtimeFamily: Label(32),
  /** Runtime artifact digests this spec may run on. */
  runtimeBuilds: DigestList(64),
  chatTemplateDigest: Digest,
  sampling: Schema.Struct({
    temperature: NonNegative,
    topP: Probability,
    /** 0 = off. */
    topK: Count,
    minP: Probability,
  }),
  systemPrompt: Schema.NullOr(Text(65_536)),
  contextSize: PositiveInt,
  /** Token limit per execution, reasoning included (the usage record's `tokenLimit`). */
  maxTokens: PositiveInt.check(Schema.isLessThanOrEqualTo(131_072)),
}).check(
  Schema.makeFilter((m) => {
    const digests = m.weightsSources.map((s) => s.digest)
    return (
      (new Set(digests).size === digests.length &&
        digests.every((d) => m.weightsDigests.includes(d))) ||
      "Expected at most one source for each of the spec's weights"
    )
  }),
)
export type ModelSpec = typeof ModelSpec.Type

/** Stored at its digest. Holds only what the model sees; scorers live in the job file. */
export const InputBlob = Schema.Struct({
  kind: Schema.Literal("input"),
  messages: Schema.Array(
    Schema.Struct({ role: Schema.Literals(["user", "assistant"]), content: Text(262_144) }),
  ).check(
    Schema.isBetweenLength(1, 64),
    Schema.makeFilter((m) => m.at(-1)?.role === "user" || "Expected the last message from user"),
  ),
})
export type InputBlob = typeof InputBlob.Type

/**
 * The exact chat-completion bytes a worker sends to its runtime, and their digest. The worker
 * records the digest; intake check 6 rebuilds it. Every field is explicit so that no runtime
 * default can change what runs. Not streamed: a llama.cpp stream leaves out the logprobs of tokens
 * without text, such as the end of turn and reasoning tags, and a recheck needs them all (SPEC §4.9).
 */
export const buildRequest = (
  spec: ModelSpec,
  input: InputBlob,
  seed: number,
): { readonly bytes: Uint8Array; readonly digest: string } => {
  const system = spec.systemPrompt === null ? [] : [{ role: "system", content: spec.systemPrompt }]
  const bytes = canonicalBytes({
    model: spec.name,
    messages: [...system, ...input.messages],
    temperature: spec.sampling.temperature,
    top_p: spec.sampling.topP,
    top_k: spec.sampling.topK,
    min_p: spec.sampling.minP,
    max_tokens: spec.maxTokens,
    seed,
    logprobs: true,
    top_logprobs: 5,
    stream: false,
  })
  return { bytes, digest: digestBytes(bytes) }
}
