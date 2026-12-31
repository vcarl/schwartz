/** The ticket loop (SPEC §4.6, §5.6): poll, check, run, seal, upload, finalize. */
import { existsSync, writeFileSync } from "node:fs"
import {
  type Assignment,
  BLAMELESS,
  digestOf,
  type Receipt,
  type RequestRefused,
  signObject,
  type Ticket,
} from "@schwartz/contracts"
import { Data, Effect, Fiber, Ref } from "effect"
import {
  type Coordinator,
  isOldNode,
  makeCoordinator,
  oldNodeAdvice,
  retried,
} from "./coordinator.ts"
import { clockSkew, describeSkew, FIX_CLOCK } from "./doctor.ts"
import { keepWeights } from "./download.ts"
import { lockHome } from "./lock.ts"
import type { Machine } from "./machine.ts"
import { idleModels, offeredModels } from "./models.ts"
import { discardOthers, openPath, readSealed, writeSealed } from "./open-result.ts"
import { Runtime } from "./runtime.ts"
import {
  boundsOf,
  execute,
  fetchInputs,
  logResuming,
  onDisk,
  Refuse,
  seal,
  Untrusted,
  verifyAssignment,
} from "./ticket.ts"
import {
  askForUpdate,
  describeOffer,
  installsItself,
  reportedState,
  restartAsked,
  type UpdateSettings,
} from "./update.ts"
import { knownModelSpecs, knownSources, saveSources, storageHostPath } from "./weights.ts"

export interface WorkerConfig {
  readonly machine: Machine
  /** `WORKER_HOME`, where the open result is kept (SPEC §5.6). */
  readonly home: string
  readonly coordinatorUrl: string
  /** For weights: a `Network`'s, which checks every address (SPEC §5.2). */
  readonly fetch: typeof globalThis.fetch
  readonly coordinatorPublicKey: string
  readonly pollSeconds: number
  /** For tests of resume: abort the process after it has run this many executions. 0 = never. */
  readonly crashAfter: number
  readonly updates: UpdateSettings
  /** How often to ask the node for an update (SPEC §5.8). */
  readonly updateSeconds: number
  /** The last request to restart that the command knew of when it started us. */
  readonly restartSeen: string
  /** An update's trial: stop at the first answered poll, and accept no ticket (SPEC §5.8). */
  readonly trial: boolean
}

/** What happened to one ticket. */
export type Outcome =
  | { readonly outcome: "receipt"; readonly ticketId: string; readonly receipt: Receipt }
  | { readonly outcome: "released"; readonly ticketId: string; readonly reason: string }
  /** The lease ended, or the ticket was not for us: the result, if any, was dropped. */
  | { readonly outcome: "dropped"; readonly ticketId: string; readonly reason: string }

const accepted = (done: Outcome) =>
  done.outcome === "receipt" && done.receipt.verdict === "accepted"

class LeaseLost extends Data.TaggedError("LeaseLost") {}

/**
 * Heartbeats at a third of the remaining lease until `work` ends. The coordinator answering
 * `TicketNotLive` or `RequestRefused` interrupts `work` and fails with `LeaseLost`. A heartbeat
 * that cannot get through is retried with backoff until the ticket's hard expiry (SPEC §5.5):
 * the last known lease end proves nothing, since the coordinator extends leases over an outage.
 * Once `finalizing` is set, an ended lease no longer cancels `work`: the finalize in flight may
 * still be answered with the receipt (SPEC §6.8).
 */
const leased = <A, E, R>(
  coordinator: Coordinator,
  ticket: Ticket,
  ticketDigest: string,
  progress: Ref.Ref<number>,
  finalizing: Ref.Ref<boolean>,
  resuming: boolean,
  work: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const expiresAt = Date.parse(ticket.expiresAt)
    const first = yield* retried(
      coordinator.heartbeat(ticketDigest, 0),
      // A resumed ticket was accepted before the crash: only its lease and expiry still count.
      resuming ? expiresAt : Date.parse(ticket.acceptBy),
      "first heartbeat",
    ).pipe(Effect.mapError(() => new LeaseLost()))
    const beats = (until: number, failures: number): Effect.Effect<never, LeaseLost> =>
      Effect.sleep(
        failures === 0
          ? Math.max(100, (until - Date.now()) / 3)
          : Math.min(250 * 2 ** failures, 15_000),
      ).pipe(
        Effect.andThen(Ref.get(progress)),
        Effect.flatMap((n) => coordinator.heartbeat(ticketDigest, n)),
        Effect.map((r) => ({ until: Date.parse(r.leaseExpiresAt), failures: 0 })),
        Effect.catch((e) => {
          if (e._tag === "TicketNotLive" || e._tag === "RequestRefused")
            return Ref.get(finalizing).pipe(
              Effect.flatMap((sent) => (sent ? Effect.never : Effect.fail(new LeaseLost()))),
            )
          return Date.now() >= expiresAt
            ? Effect.fail(new LeaseLost())
            : Effect.logWarning(`heartbeat failed (${e._tag}); retrying`).pipe(
                Effect.as({ until, failures: failures + 1 }),
              )
        }),
        Effect.flatMap((next) => beats(next.until, next.failures)),
      )
    return yield* Effect.raceFirst(work, beats(Date.parse(first.leaseExpiresAt), 0))
  })

const log = (message: string, fields: Record<string, unknown>) =>
  Effect.logInfo(message).pipe(Effect.annotateLogs(fields))

/** How a ticket ended, and why: a pause sends the operator here (SPEC §4.6). */
const logEnd = (end: Outcome) =>
  log("ticket finished", {
    ticketId: end.ticketId,
    outcome: end.outcome,
    ...(end.outcome === "receipt"
      ? { verdict: end.receipt.verdict, failedCheck: end.receipt.failedCheck }
      : { reason: end.reason }),
  })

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
      runtime.modelSpecs(),
    ).pipe(Effect.result)
    if (verified._tag === "Failure" && verified.failure instanceof Untrusted)
      return dropped(verified.failure.reason)
    const ticketDigest = digestOf(ticket)
    const release = (reason: string) =>
      retried(coordinator.release(ticketDigest, reason), Date.now() + 5_000, "release").pipe(
        Effect.timeout(5_000),
        Effect.ignore,
      )
    if (verified._tag === "Failure") {
      yield* release(verified.failure.reason)
      return { outcome: "released", ticketId, reason: verified.failure.reason } as const
    }

    // Only this ticket is live, so any other open result can never be sent (SPEC §5.6).
    const path = openPath(config.home, ticketDigest)
    yield* Effect.sync(() => discardOthers(config.home, ticketDigest))
    const resuming = existsSync(path)
    const origin = URL.parse(assignment.inputs[0]?.url ?? "")?.origin
    if (origin !== undefined)
      yield* onDisk(() => writeFileSync(storageHostPath(config.home), origin)).pipe(Effect.ignore)
    const sealedEarlier = yield* readSealed(path, ticketDigest, boundsOf(assignment))
    // All of it is there, and only has to be sent.
    if (sealedEarlier !== null) yield* logResuming(ticket, ticket.inputs.length * ticket.samples)

    const progress = yield* Ref.make(0)
    const finalizing = yield* Ref.make(false)
    const work = Effect.gen(function* () {
      const inputs = yield* fetchInputs(coordinator, assignment)
      const body = yield* execute(assignment, inputs, config, ticketDigest, progress)
      const sealed = yield* seal(body, machine, assignment)
      yield* onDisk(() => writeSealed(path, sealed.bytes))
      return sealed
    })
    const run = Effect.gen(function* () {
      const sealed = sealedEarlier ?? (yield* work)
      const deadline = Date.parse(ticket.expiresAt)
      // An upload URL that fails (it may have expired) is replaced by asking for a new one.
      // A URL refused again and again is not about the URL: release rather than retry for hours.
      let refusals = 0
      yield* retried(
        coordinator
          .upload(ticketDigest, sealed.digest, sealed.bytes.length)
          .pipe(Effect.flatMap((url) => coordinator.putBytes(url, sealed.bytes))),
        deadline,
        "result upload",
        (e) => e._tag === "StorageFailure" && e.refused && ++refusals >= 3,
      ).pipe(
        Effect.mapError((e) =>
          e._tag === "StorageFailure" && e.refused ? new Refuse({ reason: BLAMELESS.upload }) : e,
        ),
      )
      yield* Ref.set(finalizing, true)
      const envelope = signObject(machine.pair, {
        kind: "result" as const,
        ticketDigest,
        resultDigest: sealed.digest,
        executionCount: ticket.inputs.length * ticket.samples,
        machineKeyId: machine.pair.keyId,
        signedAt: new Date().toISOString(),
      })
      // Repeating a finalize returns the receipt already issued (SPEC §6.8).
      const receipt = yield* retried(
        coordinator.finalize(envelope, sealed.bytes.length),
        deadline,
        "finalize",
      )
      return { outcome: "receipt", ticketId, receipt } as const
    })

    const result = yield* leased(
      coordinator,
      ticket,
      ticketDigest,
      progress,
      finalizing,
      resuming,
      run,
    ).pipe(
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
      // The ticket ends here either way. Only a crash leaves its file for the next run.
      Effect.tap(() => Effect.sync(() => discardOthers(config.home, null))),
      Effect.onInterrupt(() =>
        release(BLAMELESS.stopping).pipe(
          Effect.andThen(logEnd({ outcome: "released", ticketId, reason: BLAMELESS.stopping })),
          Effect.andThen(Effect.sync(() => discardOthers(config.home, null))),
        ),
      ),
    )
    return result
  }).pipe(Effect.tap((end) => logEnd(end)))

const JOIN_AGAIN = "run `schwartz-worker join`, then start the worker again if it is no service"

/** Why the node refuses this worker, and what its operator can do about it. */
const refusalAdvice = Effect.fnUntraced(function* (
  reason: RequestRefused["reason"],
  coordinatorUrl: string,
) {
  switch (reason) {
    case "revoked-key":
      return `This machine was revoked, so it gets no more work. If you did not do that, ask the node's owner; to join again, ${JOIN_AGAIN}.`
    case "unknown-key":
      return `The node does not know this machine. To join it, ${JOIN_AGAIN}.`
    case "wrong-node":
      return `This machine is enrolled with another node than the one at ${new URL(coordinatorUrl).host}. To join this one, ${JOIN_AGAIN}.`
    case "clock-skew": {
      const skew = yield* clockSkew(coordinatorUrl)
      const known =
        skew === undefined || skew === null ? "this machine's clock is wrong" : describeSkew(skew)
      return `The node refuses our requests because ${known}: ${FIX_CLOCK}.`
    }
    default:
      return `The node refuses our requests (${reason}). Update the worker: \`schwartz-worker update\` says what the node offers; if that does not help, ask the node's owner.`
  }
})

/** After a refusal that only joining again can end. We stay up, or the system would restart us. */
const LOCKED_OUT_SECONDS = 600

/**
 * One poll. No assignment when there is none or the coordinator cannot be reached; `lockedOut` when
 * the node no longer takes this key; `answered` when it answered as it should; `down` when it gave no
 * answer that we understand.
 */
const pollOnce = (config: WorkerConfig, coordinator: Coordinator) =>
  retried(coordinator.poll, Date.now() + 30_000, "poll", isOldNode).pipe(
    // No ticket is live, so no open result can be resumed. An unanswered poll proves nothing.
    Effect.tap((a) => Effect.sync(() => a === null && discardOthers(config.home, null))),
    Effect.map((assignment) => ({ assignment, lockedOut: false, answered: true, down: false })),
    Effect.catch((e) =>
      Effect.gen(function* () {
        yield* Effect.logWarning(
          e._tag === "RequestRefused"
            ? yield* refusalAdvice(e.reason, config.coordinatorUrl)
            : isOldNode(e)
              ? oldNodeAdvice(config.coordinatorUrl)
              : `poll failed: ${e._tag}`,
        )
        const lockedOut =
          e._tag === "RequestRefused" && ["revoked-key", "unknown-key"].includes(e.reason)
        const down = e._tag !== "RequestRefused" && !isOldNode(e)
        return { assignment: null, lockedOut, answered: false, down }
      }),
    ),
  )

/** Polls once and handles the ticket it gets, if any. */
export const runOnce = (config: WorkerConfig) =>
  Effect.gen(function* () {
    yield* lockHome(config.home)
    const runtime = yield* Runtime
    const coordinator = yield* makeCoordinator(
      config.machine,
      config.coordinatorUrl,
      runtime.ref.artifactDigest,
      runtime.modelSpecs,
    )
    const { assignment } = yield* pollOnce(config, coordinator)
    return assignment === null ? null : yield* handleAssignment(config, coordinator, assignment)
  }).pipe(Effect.scoped)

/** How often the node is asked again what it offers, unless the chosen models change. */
const OFFERS_MS = 10 * 60_000

/**
 * Says which chosen models can get no work here, whenever that changes (SPEC §5.6), and takes over
 * new download sources for them (SPEC §5.4). Run it after a poll that gave nothing.
 */
const watchModels = (config: WorkerConfig, runtime: Runtime["Service"]) => {
  const { home } = config
  let offered: ReadonlySet<string> = new Set()
  let chosen: string | undefined
  let askAt = 0
  let said = ""
  return Effect.gen(function* () {
    const known = knownModelSpecs(home)
    const now = [...known.keys()].join()
    if (now !== chosen || Date.now() >= askAt) {
      const offers = yield* offeredModels(
        config.machine,
        config.coordinatorUrl,
        runtime.ref.artifactDigest,
      ).pipe(Effect.catchDefect(() => Effect.succeed(null)))
      // The poll says what is wrong with the node, if anything is.
      if (offers === null) return
      for (const { digest, name, weightsSources } of offers) {
        if (!known.has(digest)) continue
        yield* Effect.try({
          try: () => {
            if (digestOf(knownSources(home, digest)) !== digestOf(weightsSources))
              saveSources(home, digest, weightsSources)
          },
          catch: String,
        }).pipe(
          Effect.catch((e) =>
            Effect.logWarning(`could not save where to download ${name} from: ${e}`),
          ),
        )
      }
      offered = new Set(offers.map((o) => o.digest))
      chosen = now
      askAt = Date.now() + OFFERS_MS
    }
    const idle = idleModels(home, runtime.ref, offered, runtime.modelSpecs()).join("\n  ")
    if (idle === said) return
    said = idle
    yield* idle === ""
      ? Effect.logInfo("every chosen model can get work here now")
      : Effect.logWarning(`these models get no work here:\n  ${idle}`)
  })
}

/**
 * Says for which models the node pauses this machine because its tickets kept failing (SPEC §4.6). True
 * if there was no answer, so that it has to be asked again.
 */
const tellPauses = (coordinator: Coordinator) =>
  coordinator.pauses.pipe(
    Effect.flatMap((pauses) =>
      Effect.forEach(pauses, ({ model, failures, until }) =>
        Effect.logWarning(
          `The node gives this machine no jobs for ${model.name} until ${until}: its last ${failures} jobs for it ended without an accepted result. For each job that ended while the worker ran, its log has a line "ticket finished" that says how. \`schwartz-worker doctor\` checks the machine. It gets such jobs again by itself then; once the cause is fixed, press Resume in the console to go on at once.`,
        ),
      ),
    ),
    Effect.as(false),
    Effect.catch(() => Effect.succeed(true)),
  )

/**
 * Between jobs, looks for an update when it is time to, whatever the node says to our polls. True if
 * this worker should end, so that the command that started it installs one or reads new settings.
 * `down` is what the last poll found.
 */
const watchUpdates = (config: WorkerConfig, coordinator: Coordinator) => {
  const { home, updates } = config
  const everyMs = config.updateSeconds * 1000
  // In automatic mode the command has just asked, and ending again at once could go on for ever.
  const mayEndAt = Date.now() + everyMs
  let askAt = 0
  let said: string | null = null
  let failed = false
  let failureSaid = false
  return Effect.fnUntraced(function* (down: boolean) {
    if (restartAsked(home, config.restartSeen)) return true
    const now = Date.now()
    if (now < askAt) return false
    const asked = yield* Effect.tryPromise({
      try: () => askForUpdate(config.fetch, config.coordinatorUrl, updates),
      catch: (e) => (e instanceof Error ? e.message : String(e)),
    }).pipe(
      Effect.timeoutOrElse({
        duration: "15 seconds",
        orElse: () => Effect.fail("no answer in 15 seconds"),
      }),
      Effect.result,
    )
    if (asked._tag === "Failure") {
      // Twice, and the poll in between got through: the node is not simply down, which the poll says.
      if (failed && !down && !failureSaid) {
        failureSaid = true
        yield* Effect.logWarning(
          `could not ask the node for an update: ${asked.failure}. Trying again at every poll.`,
        )
      }
      failed = true
      return false
    }
    failed = failureSaid = false
    askAt = now + everyMs
    const offer = asked.success
    yield* coordinator.updateStatus({
      commit: updates.commit,
      mode: updates.mode,
      state: reportedState(offer),
    })
    const installs = installsItself(offer, updates)
    if (installs && now < mayEndAt) return false
    const text = describeOffer(offer, updates)
    if (text !== null && text !== said) yield* Effect.logWarning(text)
    said = text
    return installs
  })
}

/**
 * Polls until interrupted. SIGTERM interrupts it: a held ticket is released first. Returns `update`
 * when it should be started again, and in a trial whether that went well (SPEC §5.8).
 */
export const runForever = (config: WorkerConfig) =>
  Effect.gen(function* () {
    yield* lockHome(config.home)
    const runtime = yield* Runtime
    const coordinator = yield* makeCoordinator(
      config.machine,
      config.coordinatorUrl,
      runtime.ref.artifactDigest,
      runtime.modelSpecs,
    )
    const startDownloads = keepWeights({
      home: config.home,
      fetch: config.fetch,
      runtimeFamily: runtime.ref.family,
      say: (text) => void process.stderr.write(`${text}\n`),
    }).pipe(Effect.forkScoped)
    const tellIdle = watchModels(config, runtime)
    const updateDue = watchUpdates(config, coordinator)
    let nodeDown = false
    let mayBePaused = true
    let downloads: Fiber.Fiber<never> | undefined
    while (true) {
      if (!config.trial && (yield* updateDue(nodeDown))) return "update" as const
      const { assignment, lockedOut, answered, down } = yield* pollOnce(config, coordinator)
      nodeDown = down
      if (config.trial) {
        if (answered) return "trial-passed" as const
        yield* Effect.sleep(1000 * config.pollSeconds)
        continue
      }
      // Only an accepted receipt may poll again at once: a released or dropped job comes straight
      // back, and would burn its attempts (SPEC §4.6).
      let done: Outcome | null = null
      if (assignment !== null || lockedOut) {
        // A download could take the bandwidth heartbeats need. It resumes where it stopped.
        if (downloads !== undefined) yield* Fiber.interrupt(downloads)
        downloads = undefined
        if (assignment !== null) done = yield* handleAssignment(config, coordinator, assignment)
      }
      if (done !== null) mayBePaused = !accepted(done)
      if (answered && mayBePaused) mayBePaused = yield* tellPauses(coordinator)
      if (assignment === null && !lockedOut) yield* tellIdle
      // Not before the node has answered: where it is decides where weights may be.
      if (!lockedOut) downloads ??= yield* startDownloads
      if (done === null || !accepted(done))
        yield* Effect.sleep(
          1000 *
            (lockedOut ? Math.max(LOCKED_OUT_SECONDS, config.pollSeconds) : config.pollSeconds),
        )
    }
  }).pipe(Effect.scoped)
