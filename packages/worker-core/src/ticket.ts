/** Checking a ticket, running it, and sealing the result (SPEC §4.6, §5.6). */
import { existsSync } from "node:fs"
import {
  type Assignment,
  BLAMELESS,
  buildRequest,
  decodeCanonical,
  digestBytes,
  digestOf,
  type Execution,
  executionPrivacyProblems,
  headerPrivacyProblems,
  InputBlob,
  keyIdOf,
  LIMITS,
  type ResultBounds,
  type ResultHeader,
  readResult,
  resultBytesLimit,
  verifyObject,
} from "@schwartz/contracts"
import { Data, Effect, Ref } from "effect"
import { type Coordinator, retried } from "./coordinator.ts"
import type { WorkerConfig } from "./loop.ts"
import type { Machine } from "./machine.ts"
import { openPath, openResult } from "./open-result.ts"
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
      modelSpec.runtimeFamily === runtimeFamily,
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
          // Not why: the node must not learn from us what is at an address it named (SPEC §5.2).
          () => new Refuse({ reason: BLAMELESS.input }),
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

/** What this ticket lets its result hold. */
export const boundsOf = ({ ticket }: Assignment): ResultBounds => ({
  executions: ticket.inputs.length * ticket.samples,
  maxTokens: ticket.maxTokens,
})

/** A write to the open result. A full disk releases the ticket. */
export const onDisk = <A>(write: () => A) =>
  Effect.try({ try: write, catch: () => new Refuse({ reason: "could not write the open result" }) })

/** Said once by a worker that comes back to a ticket it still holds (SPEC §5.6). */
export const logResuming = ({ ticketId, inputs, samples }: Assignment["ticket"], answers: number) =>
  Effect.logInfo("resuming a ticket").pipe(
    Effect.annotateLogs({ ticketId, answers, of: inputs.length * samples }),
  )

/**
 * Runs every (input, sample) in order, with the ticket's seeds, but for those an earlier run of
 * the same ticket left in the open result (SPEC §5.6 resume). `progress` counts them. Returns the
 * result body; executions stay on disk until then.
 */
export const execute = (
  assignment: Assignment,
  inputs: ReadonlyArray<InputBlob>,
  { machine, home, crashAfter }: WorkerConfig,
  ticketDigest: string,
  progress: Ref.Ref<number>,
): Effect.Effect<Uint8Array, Refuse, Runtime> =>
  Effect.gen(function* () {
    const { ticket, modelSpec } = assignment
    const runtime = yield* Runtime
    const bounds = boundsOf(assignment)
    /** The execution at a position, before it runs. */
    const cell = (index: number) => {
      const i = Math.floor(index / ticket.samples)
      const sample = index % ticket.samples
      const input = inputs[i]
      const seed = ticket.seeds[i]?.[sample]
      const inputDigest = ticket.inputs[i]
      if (input === undefined || seed === undefined || inputDigest === undefined) return undefined
      const request = buildRequest(modelSpec, input, { seed, maxTokens: ticket.maxTokens })
      return { inputDigest, sample, seed, request }
    }
    const resuming = existsSync(openPath(home, ticketDigest))
    const open = yield* openResult(home, ticketDigest, (e, index) => {
      const c = cell(index)
      return (
        c !== undefined &&
        e.inputDigest === c.inputDigest &&
        e.sample === c.sample &&
        e.seed === c.seed &&
        e.requestDigest === c.request.digest
      )
    }).pipe(
      Effect.catchDefect(() =>
        Effect.fail(new Refuse({ reason: "could not open the open result" })),
      ),
    )
    let count = open.count
    yield* Ref.set(progress, count)
    if (resuming) yield* logResuming(ticket, count)

    const loaded = yield* runtime
      .load(modelSpec)
      .pipe(Effect.mapError((e) => new Refuse({ reason: `runtime failed to load: ${e.message}` })))
    // SPEC §5.6 template check: refuse before any input runs.
    if (loaded.chatTemplateDigest !== modelSpec.chatTemplateDigest)
      return yield* new Refuse({ reason: "chat template digest mismatch" })

    let ran = 0
    for (let c = cell(count); c !== undefined; c = cell(count)) {
      const started = performance.now()
      const done = yield* runtime.complete(c.request.bytes, ticket.maxTokens).pipe(
        Effect.catchTag("RuntimeError", (e) => Effect.succeed(failed(e.message, started))),
        Effect.catchTag("RuntimeGone", (e) =>
          Effect.fail(
            new Refuse({ reason: `input ${c.inputDigest}, sample ${c.sample}: ${e.message}` }),
          ),
        ),
      )
      const execution: Execution = {
        inputDigest: c.inputDigest,
        sample: c.sample,
        seed: c.seed,
        requestDigest: c.request.digest,
        ...done,
      }
      // SPEC §5.6: now, not after hours of work that could never be sealed.
      const leaks = executionPrivacyProblems(execution, count, machine.privateNames)
      if (leaks.length > 0) return yield* new Refuse({ reason: privateData(leaks) })
      const size = yield* onDisk(() => open.append(execution))
      count += 1
      yield* Ref.set(progress, count)
      ran += 1
      if (ran === crashAfter) process.abort()
      // Intake would reject it: better to stop now than after the last execution.
      if (size > resultBytesLimit(bounds))
        return yield* new Refuse({ reason: "the result is over the ticket's size" })
    }
    if (!runtime.weightsUnchanged())
      return yield* new Refuse({ reason: "the weights changed while the ticket ran" })
    const header: ResultHeader = {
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
      startedAt: open.startedAt,
      finishedAt: now(),
      workerBuild: runtime.workerBuild,
    }
    return yield* onDisk(() => open.body(header))
  })

const privateData = (problems: ReadonlyArray<string>) =>
  `result holds private data: ${problems.join("; ")}`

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

/** Reads the body as intake will, one execution at a time, and refuses one that holds private data. */
export const seal = (
  bytes: Uint8Array,
  machine: Machine,
  assignment: Assignment,
): Effect.Effect<{ readonly bytes: Uint8Array; readonly digest: string }, Refuse> =>
  Effect.gen(function* () {
    const problems: Array<string> = []
    const { header, digest } = yield* readResult(
      bytes,
      boundsOf(assignment),
      ({ execution, index }) =>
        Effect.sync(() => {
          if (problems.length < 10)
            problems.push(...executionPrivacyProblems(execution, index, machine.privateNames))
        }),
    ).pipe(
      Effect.mapError(
        () => new Refuse({ reason: "result does not decode or is over the ticket's size" }),
      ),
    )
    problems.push(...headerPrivacyProblems(header, machine.privateNames))
    if (problems.length > 0) return yield* new Refuse({ reason: privateData(problems) })
    return { bytes, digest }
  })
