/** The M0 runtime: no model runs. The only file allowed to import the fixtures. */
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
  /** After this many executions the process aborts, as a crash would. 0 = never. */
  readonly abortAfter: number
}

export const fakeRuntimeLayer = (options: FakeRuntimeOptions): Layer.Layer<Runtime> =>
  Layer.sync(Runtime)(() => {
    let done = 0
    return {
      ref: FAKE_RUNTIME,
      workerBuild: FAKE_WORKER_BUILD,
      modelSpecs: [digestOf(fakeModelSpec)],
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
          done += 1
          if (options.abortAfter > 0 && done >= options.abortAfter) process.abort()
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
