/** The ticket loop (SPEC §4.6, §5.6): poll, check, run, seal, upload, finalize. */
import { type Assignment, digestOf, type Receipt, signObject } from "@schwartz/contracts"
import { Data, Effect, Ref } from "effect"
import { type Coordinator, makeCoordinator, retried } from "./coordinator.ts"
import type { Machine } from "./machine.ts"
import { Runtime } from "./runtime.ts"
import { execute, fetchInputs, Refuse, seal, Untrusted, verifyAssignment } from "./ticket.ts"

export interface WorkerConfig {
  readonly machine: Machine
  readonly coordinatorUrl: string
  readonly coordinatorPublicKey: string
  readonly pollSeconds: number
}

/** What happened to one ticket. */
export type Outcome =
  | { readonly outcome: "receipt"; readonly ticketId: string; readonly receipt: Receipt }
  | { readonly outcome: "released"; readonly ticketId: string; readonly reason: string }
  /** The lease ended, or the ticket was not for us: the result, if any, was dropped. */
  | { readonly outcome: "dropped"; readonly ticketId: string; readonly reason: string }

class LeaseLost extends Data.TaggedError("LeaseLost") {}

/**
 * Heartbeats at a third of the remaining lease until `work` ends. A heartbeat the coordinator
 * answers with `TicketNotLive`, or that keeps failing until the lease has run out, interrupts
 * `work` and fails with `LeaseLost`.
 */
const leased = <A, E, R>(
  coordinator: Coordinator,
  ticketDigest: string,
  progress: Ref.Ref<number>,
  work: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const first = yield* retried(coordinator.heartbeat(ticketDigest, 0)).pipe(
      Effect.mapError(() => new LeaseLost()),
    )
    const beats = (until: number): Effect.Effect<never, LeaseLost> =>
      Effect.sleep(Math.max(100, (until - Date.now()) / 3)).pipe(
        Effect.andThen(Ref.get(progress)),
        Effect.flatMap((n) => coordinator.heartbeat(ticketDigest, n)),
        Effect.map((r) => Date.parse(r.leaseExpiresAt)),
        Effect.catch((e) =>
          e._tag === "TicketNotLive" || Date.now() >= until
            ? Effect.fail(new LeaseLost())
            : Effect.succeed(until),
        ),
        Effect.flatMap(beats),
      )
    return yield* Effect.raceFirst(work, beats(Date.parse(first.leaseExpiresAt)))
  })

const log = (message: string, fields: Record<string, unknown>) =>
  Effect.logInfo(message).pipe(Effect.annotateLogs(fields))

/** Runs one assignment to its end. A SIGTERM during it releases the ticket. */
export const handleAssignment = (
  config: WorkerConfig,
  coordinator: Coordinator,
  assignment: Assignment,
): Effect.Effect<Outcome, never, Runtime> =>
  Effect.gen(function* () {
    const { machine } = config
    const runtime = yield* Runtime
    const { ticket } = assignment
    const ticketId = ticket.ticketId
    const dropped = (reason: string): Outcome => ({ outcome: "dropped", ticketId, reason })
    const verified = yield* verifyAssignment(
      assignment,
      machine,
      config.coordinatorPublicKey,
      runtime.ref.artifactDigest,
      runtime.ref.family,
      runtime.modelSpecs,
    ).pipe(Effect.result)
    if (verified._tag === "Failure" && verified.failure instanceof Untrusted)
      return dropped(verified.failure.reason)
    const ticketDigest = digestOf(ticket)
    const release = (reason: string) =>
      retried(coordinator.release(ticketDigest, reason)).pipe(Effect.timeout(5_000), Effect.ignore)
    if (verified._tag === "Failure") {
      yield* release(verified.failure.reason)
      return { outcome: "released", ticketId, reason: verified.failure.reason }
    }

    const progress = yield* Ref.make(0)
    const run = Effect.gen(function* () {
      const inputs = yield* fetchInputs(coordinator, assignment)
      const body = yield* execute(assignment, inputs, machine, ticketDigest, progress)
      const sealed = yield* seal(body, machine)
      const url = yield* retried(
        coordinator.upload(ticketDigest, sealed.digest, sealed.bytes.length),
      )
      yield* retried(coordinator.putBytes(url, sealed.bytes))
      const receipt = yield* retried(
        coordinator.finalize(
          signObject(machine.pair, {
            kind: "result" as const,
            ticketDigest,
            resultDigest: sealed.digest,
            executionCount: body.executions.length,
            machineKeyId: machine.pair.keyId,
            signedAt: new Date().toISOString(),
          }),
        ),
      )
      return { outcome: "receipt", ticketId, receipt } as const
    })

    const result = yield* leased(coordinator, ticketDigest, progress, run).pipe(
      Effect.catch((e): Effect.Effect<Outcome> => {
        if (e instanceof Refuse)
          return release(e.reason).pipe(
            Effect.as({ outcome: "released", ticketId, reason: e.reason } as const),
          )
        // The lease is gone, or the ticket ended under us: nothing to release or send.
        if (e._tag === "LeaseLost" || e._tag === "TicketNotLive")
          return Effect.succeed(dropped("lease lost"))
        return Effect.succeed(dropped(`${e._tag}: giving up; the lease will lapse`))
      }),
      Effect.onInterrupt(() => release("worker shutting down")),
    )
    yield* log("ticket finished", { ticketId, outcome: result.outcome })
    return result
  })

/** One poll. Null when nothing is assigned or the coordinator cannot be reached. */
const pollOnce = (coordinator: Coordinator) =>
  retried(coordinator.poll).pipe(
    Effect.tapError((e) => Effect.logWarning(`poll failed: ${e._tag}`)),
    Effect.catch(() => Effect.succeed(null)),
  )

/** Polls once and handles the ticket it gets, if any. */
export const runOnce = (config: WorkerConfig) =>
  Effect.gen(function* () {
    const runtime = yield* Runtime
    const coordinator = yield* makeCoordinator(
      config.machine,
      config.coordinatorUrl,
      runtime.ref.artifactDigest,
      runtime.modelSpecs,
    )
    const assignment = yield* pollOnce(coordinator)
    return assignment === null ? null : yield* handleAssignment(config, coordinator, assignment)
  })

/** Polls until interrupted. SIGTERM interrupts it: a held ticket is released first. */
export const runForever = (config: WorkerConfig) =>
  Effect.gen(function* () {
    const runtime = yield* Runtime
    const coordinator = yield* makeCoordinator(
      config.machine,
      config.coordinatorUrl,
      runtime.ref.artifactDigest,
      runtime.modelSpecs,
    )
    while (true) {
      const assignment = yield* pollOnce(coordinator)
      // Only an accepted receipt may poll again at once: a released or dropped job comes straight
      // back, and would burn its attempts (SPEC §4.6).
      const done =
        assignment === null ? null : yield* handleAssignment(config, coordinator, assignment)
      if (done?.outcome !== "receipt" || done.receipt.verdict !== "accepted")
        yield* Effect.sleep(config.pollSeconds * 1000)
    }
  })
