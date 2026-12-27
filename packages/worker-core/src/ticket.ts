/** Checking a ticket, running it, and sealing the result (SPEC §4.6, §5.6). */
import {
  type Assignment,
  buildRequest,
  decodeCanonical,
  decodeResult,
  digestBytes,
  digestOf,
  type Execution,
  encodeResult,
  InputBlob,
  keyIdOf,
  LIMITS,
  privacyProblems,
  type ResultBody,
  verifyObject,
} from "@schwartz/contracts"
import { Data, Effect, Ref } from "effect"
import { type Coordinator, retried } from "./coordinator.ts"
import type { Machine } from "./machine.ts"
import { Runtime } from "./runtime.ts"

/** The ticket is not from this coordinator or not for this worker. Drop it without a word. */
export class Untrusted extends Data.TaggedError("Untrusted")<{ readonly reason: string }> {}
/** The ticket is genuine but this worker cannot or will not run it. Release it with the reason. */
export class Refuse extends Data.TaggedError("Refuse")<{ readonly reason: string }> {}

/** Everything is checked before anything runs. `reason` never repeats hostile data. */
export const verifyAssignment = (
  { ticket, modelSpec, inputs }: Assignment,
  machine: Machine,
  coordinatorPublicKey: string,
  runtimeBuild: string,
  runtimeFamily: string,
  heldModelSpecs: ReadonlyArray<string>,
): Effect.Effect<void, Untrusted | Refuse> =>
  Effect.gen(function* () {
    const untrusted = (ok: boolean, reason: string) =>
      ok ? Effect.void : Effect.fail(new Untrusted({ reason }))
    const refuse = (ok: boolean, reason: string) =>
      ok ? Effect.void : Effect.fail(new Refuse({ reason }))
    const coordinatorKeyId = keyIdOf(coordinatorPublicKey)
    yield* untrusted(verifyObject(coordinatorPublicKey, ticket), "bad ticket signature")
    yield* untrusted(
      ticket.node === machine.node && ticket.coordinatorKeyId === coordinatorKeyId,
      "ticket is for another node",
    )
    yield* untrusted(
      ticket.workerId === machine.workerId && ticket.machineKeyId === machine.pair.keyId,
      "ticket is for another worker",
    )
    yield* untrusted(Date.parse(ticket.expiresAt) > Date.now(), "ticket expired")
    yield* refuse(heldModelSpecs.includes(ticket.modelSpecDigest), "model spec not held")
    yield* refuse(digestOf(modelSpec) === ticket.modelSpecDigest, "model spec digest mismatch")
    yield* refuse(ticket.runtimeBuild === runtimeBuild, "runtime build not held")
    yield* refuse(
      modelSpec.runtimeFamily === runtimeFamily && modelSpec.runtimeBuilds.includes(runtimeBuild),
      "model spec does not run on this runtime",
    )
    yield* refuse(
      inputs.length === ticket.inputs.length &&
        inputs.every((x, i) => x.digest === ticket.inputs[i]),
      "inputs differ from the ticket",
    )
  })

/** A fetch that is not refused outright is retried this long, then the ticket is released. */
const INPUT_RETRY_MS = 3 * 60_000

const decodeInput = decodeCanonical(InputBlob, LIMITS.blobBytes)

/** Every input, in the ticket's order, hashed and decoded. */
export const fetchInputs = (coordinator: Coordinator, { ticket, inputs }: Assignment) =>
  Effect.forEach(
    inputs,
    ({ digest, url }) =>
      retried(
        coordinator.getBytes(url),
        Math.min(Date.parse(ticket.expiresAt), Date.now() + INPUT_RETRY_MS),
        "input fetch",
        (e) => e.refused,
      ).pipe(
        Effect.mapError(
          (e) =>
            new Refuse({
              reason: e.refused
                ? `input fetch refused with HTTP ${e.status}`
                : "could not fetch an input",
            }),
        ),
        Effect.filterOrFail(
          (bytes) => digestBytes(bytes) === digest,
          () => new Refuse({ reason: "input digest mismatch" }),
        ),
        Effect.flatMap((bytes) =>
          decodeInput(bytes).pipe(
            Effect.mapError(() => new Refuse({ reason: "input is not a valid blob" })),
          ),
        ),
      ),
    { concurrency: 8 },
  )

const now = () => new Date().toISOString()

/** Runs every (input, sample) in order, with the ticket's seeds. `progress` counts them. */
export const execute = (
  assignment: Assignment,
  inputs: ReadonlyArray<InputBlob>,
  machine: Machine,
  ticketDigest: string,
  progress: Ref.Ref<number>,
): Effect.Effect<ResultBody, Refuse, Runtime> =>
  Effect.gen(function* () {
    const { ticket, modelSpec } = assignment
    const runtime = yield* Runtime
    const loaded = yield* runtime
      .load(modelSpec)
      .pipe(Effect.mapError(() => new Refuse({ reason: "runtime failed to load the model" })))
    // SPEC §5.6 template check: refuse before any input runs.
    if (loaded.chatTemplateDigest !== modelSpec.chatTemplateDigest)
      return yield* new Refuse({ reason: "chat template digest mismatch" })
    const startedAt = now()
    const executions: Array<Execution> = []
    for (const [i, input] of inputs.entries()) {
      for (let sample = 0; sample < ticket.samples; sample++) {
        const seed = ticket.seeds[i]?.[sample] ?? 0
        const request = buildRequest(modelSpec, input, seed)
        const started = performance.now()
        const done = yield* runtime
          .complete(request.bytes)
          .pipe(Effect.catchTag("RuntimeError", (e) => Effect.succeed(failed(e.message, started))))
        executions.push({
          inputDigest: ticket.inputs[i] ?? "",
          sample,
          seed,
          requestDigest: request.digest,
          ...done,
        })
        yield* Ref.set(progress, executions.length)
      }
    }
    return {
      header: {
        ticketDigest,
        jobId: ticket.jobId,
        workload: ticket.workload,
        modelSpecDigest: ticket.modelSpecDigest,
        workerId: machine.workerId,
        hardwareId: machine.hardwareId,
        hardwareProfile: machine.hardwareProfile,
        runtime: runtime.ref,
        weightsDigests: loaded.weightsDigests,
        chatTemplateDigest: loaded.chatTemplateDigest,
        startedAt,
        finishedAt: now(),
        workerBuild: runtime.workerBuild,
      },
      executions,
    }
  })

/** An execution the runtime could not complete (SPEC §6.2: error iff finish reason `error`). */
const failed = (message: string, started: number) => ({
  output: "",
  reasoning: null,
  rawOutput: "",
  error: message.slice(0, 4_096),
  finishReason: "error" as const,
  tokens: { ids: [], logprobs: [], top: [] },
  usage: {
    promptTokens: null,
    cachedPromptTokens: null,
    completionTokens: null,
    reasoningTokens: null,
  },
  timing: {
    timeToFirstTokenMs: null,
    prefillTokensPerSecond: null,
    decodeTokensPerSecond: null,
    wallTimeMs: performance.now() - started,
  },
  peakMemoryBytes: null,
})

/** Encodes, decodes it back as intake will, and refuses a result that holds private data. */
export const seal = (
  body: ResultBody,
  machine: Machine,
  { ticket, modelSpec }: Assignment,
): Effect.Effect<{ readonly bytes: Uint8Array; readonly digest: string }, Refuse> =>
  Effect.gen(function* () {
    const sealed = encodeResult(body)
    const decoded = yield* decodeResult(sealed.bytes, {
      executions: ticket.inputs.length * ticket.samples,
      maxTokens: modelSpec.maxTokens,
    }).pipe(
      Effect.mapError(
        () => new Refuse({ reason: "result does not decode or is over the ticket's size" }),
      ),
    )
    const problems = privacyProblems(decoded, machine.privateNames)
    if (problems.length > 0)
      return yield* new Refuse({ reason: `result holds private data: ${problems.join("; ")}` })
    return sealed
  })
