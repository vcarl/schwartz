/** The one seam M1 fills with a real inference runtime (SPEC §5.6). */
import type { Execution, ModelSpec, RuntimeRef } from "@schwartz/contracts"
import { Context, Data, type Effect } from "effect"

export class RuntimeError extends Data.TaggedError("RuntimeError")<{ readonly message: string }> {}

/** What a runtime reports for one request; the worker adds the digests and the seed. */
export type Completion = Pick<
  Execution,
  | "output"
  | "reasoning"
  | "rawOutput"
  | "error"
  | "finishReason"
  | "tokens"
  | "usage"
  | "timing"
  | "peakMemoryBytes"
>

export class Runtime extends Context.Service<
  Runtime,
  {
    readonly ref: RuntimeRef
    readonly workerBuild: string
    /** Digests of the model specs this worker holds; the advertisement lists them (SPEC §5.4). */
    readonly modelSpecs: ReadonlyArray<string>
    /** Health gate, template check and weights hash for `spec`; what it found goes in the header. */
    readonly load: (spec: ModelSpec) => Effect.Effect<
      {
        readonly weightsDigests: ReadonlyArray<string>
        readonly chatTemplateDigest: string
      },
      RuntimeError
    >
    /** The exact bytes from `buildRequest`. */
    readonly complete: (request: Uint8Array) => Effect.Effect<Completion, RuntimeError>
  }
>()("@schwartz/worker-core/Runtime") {}
