/** The fake runtime: no model runs. The only file allowed to import the fixtures. */
import { digestOf } from "@schwartz/contracts"
import {
  FAKE_RUNTIME,
  FAKE_WORKER_BUILD,
  fakeCompletion,
  fakeModelSpec,
} from "@schwartz/contracts/fixtures"
import { Effect, Layer } from "effect"
import { Runtime } from "./runtime.ts"

export interface FakeRuntimeOptions {
  /** Added to every execution. */
  readonly delayMs: number
}

/** No worker image exists to take a digest of yet (SPEC §5.5), so every worker reports this one. */
export const UNPUBLISHED_WORKER_BUILD = FAKE_WORKER_BUILD

export const fakeRuntimeLayer = (options: FakeRuntimeOptions): Layer.Layer<Runtime> =>
  Layer.sync(Runtime)(() => {
    return {
      ref: FAKE_RUNTIME,
      workerBuild: FAKE_WORKER_BUILD,
      modelSpecs: () => [digestOf(fakeModelSpec)],
      load: (spec) =>
        Effect.succeed({
          weightsDigests: spec.weightsDigests,
          chatTemplateDigest: spec.chatTemplateDigest,
        }),
      complete: (request) =>
        Effect.gen(function* () {
          const started = performance.now()
          if (options.delayMs > 0) yield* Effect.sleep(options.delayMs)
          const answer = fakeCompletion(request)
          const wallTimeMs = performance.now() - started + 10
          const count = answer.tokens.ids.length
          return {
            ...answer,
            timing: {
              timeToFirstTokenMs: 5,
              prefillTokensPerSecond: 1000,
              decodeTokensPerSecond: count > 1 ? 50 : null,
              wallTimeMs,
            },
            peakMemoryBytes: 1024 * 1024,
          }
        }),
    }
  })
