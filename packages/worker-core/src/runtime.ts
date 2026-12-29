/** The seam between the ticket loop and an inference runtime (SPEC §5.6). */
import type { Execution, ModelSpec, RuntimeRef } from "@schwartz/contracts"
import { Context, Data, type Effect } from "effect"

/**
 * A load failed, or the runtime refused one request, which becomes an execution error (SPEC §5.6).
 * The message goes in results and releases: no host data.
 */
export class RuntimeError extends Data.TaggedError("RuntimeError")<{
  readonly message: string
  /** The weights, build or template are not the ones the spec names, so trying again is no use. */
  readonly mismatch?: true
}> {}
/** The runtime cannot go on with this ticket, which is released. Never the model's fault. */
export class RuntimeGone extends Data.TaggedError("RuntimeGone")<{ readonly message: string }> {}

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
    /** Digests of the model specs this worker can run now; the advertisement lists them. */
    readonly modelSpecs: () => ReadonlyArray<string>
    /** Health gate, template check and weights hash for `spec`; what it found goes in the header. */
    readonly load: (spec: ModelSpec) => Effect.Effect<
      {
        readonly weightsDigests: ReadonlyArray<string>
        readonly chatTemplateDigest: string
      },
      RuntimeError
    >
    /** The exact bytes from `buildRequest`, and the token limit they ask for. */
    readonly complete: (
      request: Uint8Array,
      maxTokens: number,
    ) => Effect.Effect<Completion, RuntimeError | RuntimeGone>
    /** Whether every answer since `load` came from the weights it hashed. */
    readonly weightsUnchanged: () => boolean
  }
>()("@schwartz/worker-core/Runtime") {}
