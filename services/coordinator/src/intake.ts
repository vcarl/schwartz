/** Intake (SPEC §5.3): the checks, the receipt, and the end of the ticket. */

import { ArtifactStore, keys } from "@schwartz/artifact-store"
import {
  buildRequest,
  decodeCanonical,
  digestOf,
  type Envelope,
  type Execution,
  executionPrivacyProblems,
  hardwareIdOf,
  headerPrivacyProblems,
  INTAKE_CHECKS,
  InputBlob,
  type IntakeCheck,
  LIMITS,
  MAX_CLOCK_SKEW_MS,
  type ModelSpec,
  type Receipt,
  RequestRefused,
  type ResultBounds,
  readResult,
  resultBytesLimit,
  signObject,
  type Ticket,
  verifyObject,
} from "@schwartz/contracts"
import { ReceiptRow, RuntimeBuildRow, type WorkerRow } from "@schwartz/db-schema"
import { Context, Effect, Exit, Fiber, FiberMap, Layer, Option, Semaphore } from "effect"
import { SqlClient } from "effect/sql"
import { appendLog, lockLog } from "./log.ts"
import { CoordinatorKey, iso, now } from "./node.ts"
import { nonEmpty, rowsOf } from "./sql.ts"
import {
  type ExecutionSummary,
  endTicket,
  lockLiveTicket,
  lockWorker,
  modelSpecOf,
  type ResultSummary,
  summarize,
} from "./tickets.ts"

interface Failure {
  readonly check: IntakeCheck
  readonly reason: string
}

export interface Expected {
  readonly ticket: Ticket
  readonly ticketDigest: string
  readonly spec: ModelSpec
  /** What the ticket's build is registered for now: the owner may have corrected it (SPEC §4.5). */
  readonly family: string | null
  /** By digest, for every input the ticket names. */
  readonly inputs: ReadonlyMap<string, InputBlob>
  /** As enrolled. */
  readonly hardwareId: string
  /** Coordinator time, in ms. */
  readonly at: number
}

/** Check 4: the body is the one the envelope names, and it answers this ticket. */
const bodyProblem = (
  result: ResultSummary,
  envelope: Envelope,
  { ticket, ticketDigest, hardwareId }: Expected,
): string | undefined => {
  const { header } = result
  if (result.digest !== envelope.resultDigest) return "the body does not hash to its digest"
  if (result.executions.length !== envelope.executionCount)
    return "the envelope's execution count is wrong"
  if (header.ticketDigest !== ticketDigest) return "ticketDigest is not this ticket's"
  if (header.jobId !== ticket.jobId) return "jobId is not the ticket's"
  if (header.modelSpecDigest !== ticket.modelSpecDigest)
    return "modelSpecDigest is not the ticket's"
  if (header.workerId !== ticket.workerId) return "workerId is not the ticket's"
  if (header.hardwareId !== hardwareId || hardwareIdOf(header.hardwareProfile) !== hardwareId)
    return "the hardware is not the enrolled hardware"
  return undefined
}

/** Check 5. A ticket only ever names a build that was on the manifest for its spec's family. */
const runtimeProblem = (
  { header }: ResultSummary,
  { ticket, spec, family }: Expected,
): string | undefined => {
  if (header.runtime.artifactDigest !== ticket.runtimeBuild)
    return "the runtime is not the ticket's runtime build"
  if (family !== spec.runtimeFamily)
    return "the runtime build is not registered for the model spec's family"
  if (header.runtime.family !== spec.runtimeFamily)
    return "the runtime family is not the model spec's"
  if (digestOf(header.weightsDigests) !== digestOf(spec.weightsDigests))
    return "the weights are not the model spec's"
  if (header.chatTemplateDigest !== spec.chatTemplateDigest)
    return "the chat template is not the model spec's"
  return undefined
}

/** Check 6: every (input, sample) once, with the ticket's seed and the request we would send. */
const executionsCheck = ({ ticket, spec, inputs }: Expected) => {
  const seeds = new Map(ticket.inputs.map((digest, i) => [digest, ticket.seeds[i]]))
  const seen = new Set<string>()
  return {
    problemWith: (e: Execution, i: number): string | undefined => {
      const input = inputs.get(e.inputDigest)
      const seed = seeds.get(e.inputDigest)?.[e.sample]
      if (input === undefined || seed === undefined)
        return `execution ${i} is for an input or sample the ticket does not have`
      const cell = `${e.inputDigest} ${e.sample}`
      if (seen.has(cell)) return `execution ${i} repeats an input and sample`
      seen.add(cell)
      if (e.seed !== seed) return `execution ${i} does not have the ticket's seed`
      if (
        e.requestDigest !== buildRequest(spec, input, { seed, maxTokens: ticket.maxTokens }).digest
      )
        return `execution ${i} does not have the expected request digest`
      return undefined
    },
    /** Once every execution has passed. */
    missing: (): string | undefined => {
      const wanted = ticket.inputs.length * ticket.samples
      return seen.size === wanted ? undefined : `${wanted - seen.size} executions are missing`
    },
  }
}

/** Check 8. The worker's clock may be off by as much as its requests may (SPEC §6.8). */
const timingProblem = ({ header }: ResultSummary, { ticket, at }: Expected): string | undefined => {
  const started = Date.parse(header.startedAt)
  const finished = Date.parse(header.finishedAt)
  if (started > finished) return "finishedAt is before startedAt"
  if (started < Date.parse(ticket.issuedAt) - MAX_CLOCK_SKEW_MS)
    return "startedAt is before the lease"
  if (finished > at + MAX_CLOCK_SKEW_MS) return "finishedAt is in the future"
  return undefined
}

/** Check 8: tokens and speeds wherever the runtime had something to measure. */
const telemetryProblem = (
  { finishReason, rawOutput, timing, tokens }: Execution,
  i: number,
): string | undefined => {
  if (finishReason === "error") return undefined
  if (rawOutput !== "" && tokens.ids.length === 0) return `execution ${i} has output but no tokens`
  if (tokens.ids.length > 1 && Object.values(timing).includes(null))
    return `execution ${i} has no timing`
  return undefined
}

export const boundsOf = (ticket: Ticket): ResultBounds => ({
  executions: ticket.inputs.length * ticket.samples,
  maxTokens: ticket.maxTokens,
})

/**
 * Checks 4 to 8 on the uploaded bytes, keeping only a summary of each execution. The checks on
 * executions run as they are read, but count in the order of SPEC §5.3: a body that turns out
 * broken at its last line fails check 4, whatever its first line did.
 * `result` is set once check 4 shows it is this ticket's.
 */
export const examine = Effect.fnUntraced(function* (
  bytes: Uint8Array,
  envelope: Envelope,
  expected: Expected,
): Effect.fn.Return<{ readonly failure: Failure | null; readonly result: ResultSummary | null }> {
  const executions: Array<ExecutionSummary> = []
  const check6 = executionsCheck(expected)
  let executionsProblem: string | undefined
  const privacy: Array<string> = []
  let telemetry: string | undefined
  const read = yield* readResult(bytes, boundsOf(expected.ticket), ({ execution, digest, index }) =>
    Effect.sync(() => {
      executions.push(summarize(execution, digest))
      executionsProblem ??= check6.problemWith(execution, index)
      if (privacy.length < 10) privacy.push(...executionPrivacyProblems(execution, index))
      telemetry ??= telemetryProblem(execution, index)
    }),
  ).pipe(Effect.catch((e) => Effect.succeed({ reason: e.message })))
  if ("reason" in read) return { failure: { check: "body", reason: read.reason }, result: null }

  const result: ResultSummary = { header: read.header, digest: read.digest, executions }
  const mismatch = bodyProblem(result, envelope, expected)
  if (mismatch !== undefined) return { failure: { check: "body", reason: mismatch }, result: null }
  const problems = [
    ["runtime", runtimeProblem(result, expected)],
    ["executions", executionsProblem ?? check6.missing()],
    ["privacy", [...headerPrivacyProblems(read.header), ...privacy].join("; ") || undefined],
    ["timing", timingProblem(result, expected) ?? telemetry],
  ] as const
  for (const [check, reason] of problems)
    if (reason !== undefined) return { failure: { check, reason }, result }
  return { failure: null, result }
})

/** Reads the upload once, and keeps the bytes it checked if they pass (SPEC §5.2). */
const examineUpload = Effect.fnUntraced(function* (
  envelope: Envelope,
  ticket: Ticket,
  hardwareId: string,
) {
  const store = yield* ArtifactStore
  const spec = yield* modelSpecOf(ticket.modelSpecDigest)
  const maxBytes = resultBytesLimit(boundsOf(ticket))
  const upload = yield* store.get(keys.incoming(envelope.ticketDigest), maxBytes).pipe(
    Effect.catchTags({
      ObjectNotFound: () => Effect.succeed("nothing was uploaded"),
      ObjectTooLarge: () => Effect.succeed(`larger than ${maxBytes} bytes`),
    }),
  )
  if (typeof upload === "string")
    return { failure: { check: "body", reason: upload } satisfies Failure, result: null }

  const inputs = yield* Effect.forEach(
    ticket.inputs,
    (digest) =>
      store.get(keys.input(digest), LIMITS.blobBytes).pipe(
        Effect.flatMap(decodeCanonical(InputBlob, LIMITS.blobBytes)),
        Effect.map((input) => [digest, input] as const),
      ),
    { concurrency: 16 },
  )
  const sql = yield* SqlClient.SqlClient
  const [build] = yield* rowsOf(RuntimeBuildRow)(
    sql`SELECT * FROM runtime_builds WHERE digest = ${ticket.runtimeBuild}`,
  )
  const examined = yield* examine(upload, envelope, {
    ticket,
    ticketDigest: envelope.ticketDigest,
    spec,
    family: build?.family ?? null,
    inputs: new Map(inputs),
    hardwareId,
    at: yield* now,
  })
  if (examined.failure === null) yield* store.put(keys.result(envelope.resultDigest), upload)
  return examined
})

/**
 * Where submissions run. One at a time for the whole node, from its download to its receipt, since
 * a body and one decoded execution can take hundreds of megabytes; and at most one running or waiting per worker.
 * They run in fibers of their own: a worker that hangs up stops nothing, so its ticket still ends.
 * ponytail: decode in worker threads, several at once, when submissions queue up.
 */
export class Intake extends Context.Service<
  Intake,
  {
    readonly turn: Semaphore.Semaphore
    readonly byWorker: FiberMap.FiberMap<string, Receipt>
  }
>()("@schwartz/coordinator/Intake") {
  static readonly layer = Layer.effect(
    Intake,
    Effect.all({ turn: Semaphore.make(1), byWorker: FiberMap.make<string, Receipt>() }),
  )
}

/** The receipt already issued for this ticket and result, if there is one (SPEC §6.8). */
const issuedReceipt = Effect.fnUntraced(function* (workerId: string, envelope: Envelope) {
  const sql = yield* SqlClient.SqlClient
  const [row] = yield* rowsOf(ReceiptRow)(
    sql`SELECT r.* FROM receipts r JOIN tickets t ON t.id = r.ticket_id
      WHERE t.digest = ${envelope.ticketDigest} AND t.worker_id = ${workerId}
        AND r.result_digest = ${envelope.resultDigest}`,
  )
  return row?.receipt
})

/** Check 9 (SPEC §4.6). Exact, because acceptances hold the log lock and so never overlap. */
const replayed = Effect.fnUntraced(function* (result: ResultSummary) {
  const sql = yield* SqlClient.SqlClient
  const used = yield* sql`
    SELECT 1 FROM receipts WHERE verdict = 'accepted' AND result_digest = ${result.digest}
    UNION ALL
    SELECT 1 FROM executions WHERE digest IN ${sql.in(result.executions.map((e) => e.digest))}
    LIMIT 1`
  return used.length > 0
})

/**
 * Rules on a submission. Checks 1 and 2 refuse it and change nothing; any later failure rejects it.
 * A submission already ruled on gets its receipt again.
 */
export const finalize = Effect.fnUntraced(function* (worker: WorkerRow, envelope: Envelope) {
  if (
    envelope.machineKeyId !== worker.machineKeyId ||
    !verifyObject(worker.enrollment.machinePublicKey, envelope)
  )
    return yield* new RequestRefused({ reason: "bad-signature" })
  const sql = yield* SqlClient.SqlClient
  const { turn, byWorker } = yield* Intake
  while (true) {
    const issued = yield* issuedReceipt(worker.id, envelope)
    if (issued !== undefined) return issued
    // Nobody without a live ticket may wait in line.
    yield* sql.withTransaction(lockLiveTicket(worker.id, envelope.ticketDigest))
    const earlier = yield* FiberMap.get(byWorker, worker.id)
    if (Option.isSome(earlier)) {
      // Then look again: it issued this receipt, or ended this ticket, or failed and we may try.
      yield* Fiber.await(earlier.value)
      continue
    }
    const mine = yield* FiberMap.run(byWorker, worker.id, turn.withPermit(rule(worker, envelope)), {
      onlyIfMissing: true,
    })
    // Another request started one since we looked: `run` returned an interrupted fiber.
    const exit = mine.pollUnsafe()
    if (exit !== undefined && Exit.hasInterrupts(exit)) continue
    return yield* Fiber.join(mine)
  }
})

/** Check 2 runs before the download, since time has passed, and again in the final transaction. */
const rule = Effect.fnUntraced(function* (worker: WorkerRow, envelope: Envelope) {
  const sql = yield* SqlClient.SqlClient
  const key = yield* CoordinatorKey
  const issued = yield* issuedReceipt(worker.id, envelope)
  if (issued !== undefined) return issued
  const live = yield* sql.withTransaction(lockLiveTicket(worker.id, envelope.ticketDigest))
  const examined = yield* examineUpload(envelope, live.row.ticket, worker.enrollment.hardwareId)

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* lockWorker(worker.id)
      const { row, at } = yield* lockLiveTicket(worker.id, envelope.ticketDigest)
      const logIndex = ((yield* lockLog)?.index ?? -1) + 1
      const { result } = examined
      const failure: Failure | null =
        examined.failure === null && result !== null && (yield* replayed(result))
          ? { check: "replay", reason: "the result or one of its executions was already accepted" }
          : examined.failure
      const verdict = failure === null ? "accepted" : "rejected"
      const reason = failure?.reason.slice(0, 900).toWellFormed() ?? null

      const receipt: Receipt = signObject(key, {
        kind: "receipt",
        resultDigest: envelope.resultDigest,
        ticketDigest: envelope.ticketDigest,
        verdict,
        checks:
          failure === null
            ? INTAKE_CHECKS
            : INTAKE_CHECKS.slice(0, INTAKE_CHECKS.indexOf(failure.check)),
        failedCheck: failure?.check ?? null,
        reason,
        requester: row.ticket.requester,
        receivedAt: iso(at),
        logIndex,
        coordinatorKeyId: key.keyId,
      })
      yield* appendLog({
        type: "receipt",
        payload: {
          receiptDigest: digestOf(receipt),
          resultDigest: envelope.resultDigest,
          ticketDigest: envelope.ticketDigest,
          workerId: worker.id,
          verdict,
        },
      })
      yield* sql`INSERT INTO receipts ${sql.insert({
        ticketId: row.id,
        receipt: JSON.stringify(receipt),
      })}`
      if (failure === null && result !== null)
        yield* sql`INSERT INTO executions ${sql.insert(
          nonEmpty(
            result.executions.map((e) => ({
              digest: e.digest,
              ticketId: row.id,
              inputDigest: e.inputDigest,
              sample: e.sample,
            })),
          ),
        )}`
      yield* endTicket(row, {
        outcome: verdict,
        reason: failure === null ? null : `${failure.check}: ${reason}`,
        at,
        result,
      })
      return receipt
    }),
  )
})
