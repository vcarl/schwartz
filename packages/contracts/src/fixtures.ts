/** The fake runtime and a job for it, shared by the worker, the services' tests and e2e. */
import { digestBytes, digestOf } from "./canonical.ts"
import type { JobFile } from "./job-file.ts"
import type { InputBlob, ModelSpec } from "./model-spec.ts"
import type { Execution } from "./result.ts"
import type { RuntimeRef } from "./ticket.ts"

const named = (name: string) => digestBytes(new TextEncoder().encode(`schwartz fixture: ${name}`))

export const FAKE_RUNTIME: RuntimeRef = {
  family: "fake",
  version: "1",
  backend: "cpu",
  artifactDigest: named("runtime build"),
}

/** No worker image exists to take a digest of yet. */
export const FAKE_WORKER_BUILD: string = named("worker build")

export const fakeModelSpec: ModelSpec = {
  kind: "model-spec",
  name: "fake-model",
  weightsDigests: [named("weights")],
  weightsSources: [],
  runtimeFamily: FAKE_RUNTIME.family,
  runtimeBuilds: [FAKE_RUNTIME.artifactDigest],
  chatTemplateDigest: named("chat template"),
  sampling: { temperature: 0, topP: 1, topK: 0, minP: 0 },
  systemPrompt: "Answer with the answer only.",
  contextSize: 4096,
  maxTokens: 64,
}

const ask = (content: string): InputBlob => ({
  kind: "input",
  messages: [{ role: "user", content }],
})

/**
 * Two items, two samples each. The fake runtime gets `fake/repeat` right and `fake/sum` wrong,
 * so a correct verifier grades two executions 1 and two 0.
 */
export const fakeJobFile: JobFile = {
  requester: "owner",
  requesterReference: "fake-job-1",
  workload: "eval",
  purpose: "requested",
  modelSpecDigest: digestOf(fakeModelSpec),
  release: { id: "2027.1-rc1", itemSetDigest: named("item set") },
  requiresAttestation: "none",
  samples: 2,
  terms: { deadline: null, serviceClass: "interruptible" },
  items: [
    {
      key: "fake/repeat",
      input: ask("Repeat this word: tangerine"),
      scorer: { kind: "exact-match", expected: "tangerine" },
    },
    {
      key: "fake/sum",
      input: ask("What is 2 + 2?"),
      scorer: { kind: "exact-match", expected: "4" },
    },
  ],
}

export type FakeCompletion = Pick<
  Execution,
  "output" | "reasoning" | "rawOutput" | "error" | "finishReason" | "tokens" | "usage"
>

/**
 * What the fake runtime answers to the exact request bytes `buildRequest` made: the word after
 * "Repeat this word: ", else "I do not know". One token per character, cut at `max_tokens`.
 */
export const fakeCompletion = (request: Uint8Array): FakeCompletion => {
  const { messages, max_tokens } = JSON.parse(new TextDecoder().decode(request)) as {
    messages: ReadonlyArray<{ content: string }>
    max_tokens: number
  }
  const prompt = messages.at(-1)?.content ?? ""
  const answer = /^Repeat this word: (.+)$/.exec(prompt)?.[1] ?? "I do not know"
  const ids = Array.from(answer, (c) => c.codePointAt(0) ?? 0).slice(0, max_tokens)
  const output = String.fromCodePoint(...ids)
  return {
    output,
    reasoning: null,
    rawOutput: output,
    error: null,
    finishReason: output === answer ? "stop" : "length",
    tokens: {
      ids,
      logprobs: ids.map(() => -0.25),
      top: ids.map((id) => [
        [id, -0.25],
        [id + 1, -2.5],
      ]),
    },
    usage: {
      promptTokens: messages.reduce((n, m) => n + m.content.length, 0),
      cachedPromptTokens: 0,
      completionTokens: ids.length,
      reasoningTokens: 0,
    },
  }
}

/**
 * One code item and one exact-match item, one sample each. The fake runtime answers neither
 * with code, so a correct verifier grades the code item 0 and the repeat item 1.
 */
export const fakeCodeJobFile: JobFile = {
  ...fakeJobFile,
  requesterReference: "fake-code-job-1",
  samples: 1,
  items: [
    {
      key: "fake-code/add",
      input: ask("Write a Python function add(a, b) that returns their sum."),
      scorer: { kind: "code-exec", language: "python", testCode: "assert add(2, 3) == 5\n" },
    },
    {
      key: "fake-code/repeat",
      input: ask("Repeat this word: tangerine"),
      scorer: { kind: "exact-match", expected: "tangerine" },
    },
  ],
}
