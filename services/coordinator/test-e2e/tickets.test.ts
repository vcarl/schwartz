/** Queue, leases and intake against Postgres and S3, on a test clock and with no sweep running. */
import { randomUUID } from "node:crypto"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeServices } from "@effect/platform-node"
import { expect, layer } from "@effect/vitest"
import { ArtifactStore, keys } from "@schwartz/artifact-store"
import {
  BLAMELESS,
  digestBytes,
  digestOf,
  type Execution,
  encodeResult,
  generateKeyPair,
  hardwareIdOf,
  INTAKE_CHECKS,
  type ModelSpec,
  type ResultBody,
  type ResultHeader,
  type Ticket,
  verifyLogChain,
  verifyObject,
} from "@schwartz/contracts"
import { FAKE_RUNTIME } from "@schwartz/contracts/fixtures"
import type { JobFile } from "@schwartz/contracts/job-file"
import { LogEntryRow, WorkerRow } from "@schwartz/db-schema"
import { layerTestDatabase } from "@schwartz/db-schema/testing"
import { Cause, ConfigProvider, Deferred, Effect, Fiber, FiberMap, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { finalize, Intake } from "../src/intake.ts"
import { logCoordinatorKey } from "../src/log.ts"
import { pausesOf, resumedAt } from "../src/matching.ts"
import { CoordinatorKey, iso, now, Settings } from "../src/node.ts"
import { deleteOrphans } from "../src/orphans.ts"
import {
  addJob,
  addModel,
  addRuntime,
  enroll,
  requeueJob,
  revoke,
  showJob,
  usageOf,
} from "../src/owner.ts"
import { rowsOf } from "../src/sql.ts"
import { heartbeat, keepAlive, release, sweep, ticketFor } from "../src/tickets.ts"
import { jobFor, newModel, newWorker, run, s3, type TestWorker } from "./support.ts"

const coordinator = generateKeyPair()
const Live = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* (yield* ArtifactStore).createBucket
    yield* logCoordinatorKey
    yield* addRuntime(FAKE_RUNTIME.family, FAKE_RUNTIME.artifactDigest)
    yield* keepAlive
  }),
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerTestDatabase,
      NodeServices.layer,
      Intake.layer,
      Layer.succeed(CoordinatorKey, coordinator),
      ArtifactStore.layer.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(s3)))),
      Settings.layer.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({})))),
    ),
  ),
)

const directory = mkdtempSync(join(tmpdir(), "coordinator-"))
const file = (value: unknown) => {
  const path = join(directory, `${digestOf(value)}.json`)
  writeFileSync(path, JSON.stringify(value))
  return path
}

const enrolled = Effect.fnUntraced(function* (model: ModelSpec) {
  const worker = newWorker(coordinator.keyId, model)
  yield* enroll(file(worker.enrollmentRequest(iso(yield* now))), "alice")
  return worker
})
const queued = (model: ModelSpec, over: Partial<JobFile> = {}) =>
  Effect.map(addJob(file(jobFor(model, over))), (j) => j.jobId)
/** A model of its own, with this many workers and jobs. */
const setup = Effect.fnUntraced(function* (workers: number, jobs: number) {
  // Each test's clock starts over, so the record of being alive must too.
  yield* elapse(0)
  const model = newModel()
  yield* addModel(file(model))
  return {
    model,
    workers: yield* Effect.forEach(Array.from({ length: workers }), () => enrolled(model)),
    jobs: yield* Effect.forEach(Array.from({ length: jobs }), () => queued(model)),
  }
})
const poll = Effect.fnUntraced(function* (worker: TestWorker | undefined) {
  if (worker === undefined) throw new Error("no worker")
  return yield* ticketFor(worker.workerId, worker.advertisement(iso(yield* now)))
})
const leased = Effect.fnUntraced(function* (worker: TestWorker | undefined) {
  const ticket = yield* poll(worker)
  if (worker === undefined || ticket === null) throw new Error("expected a ticket")
  return { worker, ticket, digest: digestOf(ticket) }
})
/** Uploads `bytes` (the body's own, unless given) and finalizes. */
const submit = Effect.fnUntraced(function* (
  worker: TestWorker,
  ticket: Ticket,
  body: ResultBody,
  bytes: Uint8Array = encodeResult(body).bytes,
) {
  const store = yield* ArtifactStore
  const sql = yield* SqlClient.SqlClient
  yield* store.put(keys.incoming(digestOf(ticket)), bytes)
  const [row] = yield* rowsOf(WorkerRow)(sql`SELECT * FROM workers WHERE id = ${worker.workerId}`)
  if (row === undefined) throw new Error("not enrolled")
  return yield* finalize(row, worker.envelope(ticket, body))
})
/** Time passes with the coordinator up: its record of being alive keeps pace (SPEC §5.5). */
const elapse = Effect.fnUntraced(function* (seconds: number) {
  const sql = yield* SqlClient.SqlClient
  yield* TestClock.adjust(`${seconds} seconds`)
  yield* sql`UPDATE coordinator_alive SET at = ${iso(yield* now)}`
})
const outcomes = (jobId: string) =>
  Effect.map(usageOf(jobId), (records) => records.map((r) => `${r.attempt} ${r.outcome}`))

// The clock starts at 1970. Moving it by years would run every timer in the database pool.
layer(Live)("tickets and intake", (it) => {
  it.effect("concurrent polls never give one job to two workers", () =>
    Effect.gen(function* () {
      const { workers, jobs } = yield* setup(8, 3)
      // Each worker polls twice at once: it must not get two jobs either (SPEC §5.6).
      const tickets = yield* Effect.forEach([...workers, ...workers], poll, {
        concurrency: "unbounded",
      })
      const given = new Map(tickets.flatMap((t) => (t === null ? [] : [[digestOf(t), t]])))
      expect([...given.values()].map((t) => t.jobId).sort()).toEqual([...jobs].sort())
      expect(new Set([...given.values()].map((t) => t.workerId)).size).toBe(3)
    }),
  )

  it.effect("the oldest job goes first; its ticket is signed, and the same on the next poll", () =>
    Effect.gen(function* () {
      const { model, workers, jobs } = yield* setup(1, 1)
      yield* elapse(1)
      yield* queued(model)
      const { worker, ticket } = yield* leased(workers[0])
      expect(ticket.jobId).toBe(jobs[0])
      expect(verifyObject(coordinator.publicKey, ticket)).toBe(true)
      expect(digestOf(yield* poll(worker))).toBe(digestOf(ticket))
    }),
  )

  it.effect("matches on model, manifest, attestation and availability (SPEC §5.4)", () =>
    Effect.gen(function* () {
      const { model, workers } = yield* setup(1, 0)
      const [worker] = workers
      if (worker === undefined) return
      yield* queued(model, { requiresAttestation: "apple" })
      expect(yield* poll(worker)).toBeNull()

      yield* queued(model)
      const ad = worker.advertisement(iso(yield* now))
      // A build that is not registered, and one that is, for another family (SPEC §4.5).
      const build = digestOf(`a build for ${worker.workerId}`)
      const claims = { ...ad, runtimeBuilds: [build] }
      expect(yield* ticketFor(worker.workerId, claims)).toBeNull()
      yield* addRuntime("other", build)
      expect(yield* ticketFor(worker.workerId, claims)).toBeNull()
      expect(
        yield* ticketFor(worker.workerId, { ...ad, availability: { status: "draining" } }),
      ).toBeNull()
      expect(yield* ticketFor(worker.workerId, { ...ad, modelSpecs: [] })).toBeNull()
      expect(yield* poll(worker)).not.toBeNull()
    }),
  )

  it.effect("any registered build of the family will do, and the ticket names it (SPEC §4.5)", () =>
    Effect.gen(function* () {
      const { model, workers } = yield* setup(1, 1)
      const [worker] = workers
      if (worker === undefined) return
      const build = digestOf(`a newer build for ${worker.workerId}`)
      const ad = { ...worker.advertisement(iso(yield* now)), runtimeBuilds: [build] }
      expect(yield* ticketFor(worker.workerId, ad)).toBeNull()
      yield* addRuntime(model.runtimeFamily, build)
      expect(yield* ticketFor(worker.workerId, ad)).toMatchObject({
        runtimeBuild: build,
        modelSpecDigest: digestOf(model),
      })
    }),
  )

  it.effect(
    "refuses a result of a build whose family was corrected meanwhile (SPEC §4.5, §5.3)",
    () =>
      Effect.gen(function* () {
        const { model, workers, jobs } = yield* setup(1, 1)
        const [worker] = workers
        if (worker === undefined) return
        const build = digestOf(`a misfiled build for ${worker.workerId}`)
        yield* addRuntime(model.runtimeFamily, build)
        const ad = { ...worker.advertisement(iso(yield* now)), runtimeBuilds: [build] }
        const ticket = yield* ticketFor(worker.workerId, ad)
        if (ticket === null) throw new Error("expected a ticket")
        yield* addRuntime("other", build)
        const honest = run(ticket, model, iso(yield* now))
        const runtime = { ...honest.header.runtime, artifactDigest: build }
        const body = { ...honest, header: { ...honest.header, runtime } }
        expect(yield* submit(worker, ticket, body)).toMatchObject({
          verdict: "rejected",
          failedCheck: "runtime",
          reason: "the runtime build is not registered for the model spec's family",
        })
        expect((yield* showJob(jobs[0] ?? "")).state).toBe("queued")
      }),
  )

  it.effect("the job sets the token limit, the ticket signs it and intake holds to it", () =>
    Effect.gen(function* () {
      const { model, workers } = yield* setup(2, 0)
      yield* queued(model, { maxTokens: 6 })
      yield* elapse(1)
      const roomy = yield* queued(model, { maxTokens: 100 })
      const { worker, ticket } = yield* leased(workers[0])
      const second = yield* leased(workers[1])
      expect([ticket.maxTokens, second.ticket.maxTokens]).toEqual([6, 100])
      expect(ticket.modelSpecDigest).toBe(second.ticket.modelSpecDigest)

      const at = iso(yield* now)
      const cut = run(ticket, model, at)
      expect(cut.executions.map((e) => e.finishReason)).toEqual(Array(4).fill("length"))
      // Longer answers than the job allows, then answers to a request with another limit.
      const long = { ...run({ ...ticket, maxTokens: 100 }, model, at), header: cut.header }
      expect(yield* submit(worker, ticket, long)).toMatchObject({
        failedCheck: "body",
        reason: "execution 0: more than 6 tokens",
      })
      const short = run({ ...second.ticket, maxTokens: 6 }, model, at)
      const header = { ...short.header, ticketDigest: second.digest }
      expect(yield* submit(second.worker, second.ticket, { ...short, header })).toMatchObject({
        failedCheck: "executions",
        reason: "execution 0 does not have the expected request digest",
      })
      const [record] = yield* usageOf(roomy)
      expect(record?.tokenLimit).toBe(100)
    }),
  )

  it.effect("refuses a job whose token limit is not below the model's context (SPEC §5.4)", () =>
    Effect.gen(function* () {
      const { model } = yield* setup(0, 0)
      const add = (maxTokens: number) => queued(model, { maxTokens })
      expect(yield* Effect.flip(add(model.contextSize))).toMatchObject({
        message: expect.stringContaining("must be smaller"),
      })
      yield* add(model.contextSize - 1)
    }),
  )

  it.effect("says why a job waits, and never otherwise than matching decides (SPEC §8.2)", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* elapse(0)
      const family = `family-${randomUUID().slice(0, 8)}`
      const model = { ...newModel(), runtimeFamily: family }
      const build = digestOf(family)
      yield* addModel(file(model))
      const jobId = yield* queued(model)
      const says = Effect.map(showJob(jobId), (j) => j.reason)
      const noBuild = `no worker has a registered build for its runtime family, ${family}`
      expect(yield* says).toBe(noBuild)

      const [a, b] = [yield* enrolled(model), yield* enrolled(model)]
      /** Polls, so that the job would go to `w` if it could, and returns what the owner is told. */
      const after = Effect.fnUntraced(function* (w: TestWorker, over: object = {}) {
        const ad = { ...w.advertisement(iso(yield* now)), runtimeBuilds: [build], ...over }
        const before = yield* ticketFor(w.workerId, ad)
        expect(before).toBeNull()
        return yield* says
      })
      expect(yield* after(a)).toBe(noBuild)
      yield* addRuntime(family, build)
      // Now it could: the reason says so before anyone polls.
      expect(yield* says).toBe("waiting for a worker: 1 can take it")
      expect(yield* after(a, { modelSpecs: [] })).toBe("no worker holds this model")
      expect(yield* after(b, { runtimeBuilds: [FAKE_RUNTIME.artifactDigest] })).toBe(
        `no worker that holds this model has a registered build for its runtime family, ${family}`,
      )
      const unavailable = "every worker that could take it is unavailable: "
      const draining = { availability: { status: "draining" } }
      expect(yield* after(a, draining)).toBe(`${unavailable}1 offline`)

      yield* sql`UPDATE workers SET drained_at = now(), drained_by = operator_id
        WHERE id = ${a.workerId}`
      expect(yield* after(a)).toBe(`${unavailable}1 drained`)
      yield* sql`UPDATE workers SET drained_at = NULL, drained_by = NULL WHERE id = ${a.workerId}`

      const held = yield* ticketFor(b.workerId, {
        ...b.advertisement(iso(yield* now)),
        runtimeBuilds: [build],
      })
      expect(yield* says).toBeNull()
      yield* release(b.workerId, digestOf(held), "no memory")
      expect(yield* says).toBe("waiting for a worker: 1 can take it")
      // Three polls without a word: it is switched off, whatever it said last (SPEC §8.2).
      yield* elapse(90)
      expect(yield* after(b)).toBe(`${unavailable}1 offline, 1 in the pause after failing this job`)
      yield* revoke(b.workerId)
      expect(yield* says).toBe(`${unavailable}1 offline`)

      const apple = yield* queued(model, { requiresAttestation: "apple" })
      expect((yield* showJob(apple)).reason).toBe(
        "it needs a worker with apple attestation, and there is none",
      )
    }),
  )

  it.effect("heartbeats move the lease up to the hard expiry (SPEC §4.6)", () =>
    Effect.gen(function* () {
      const { workers } = yield* setup(1, 1)
      const { worker, ticket, digest } = yield* leased(workers[0])
      yield* elapse(119)
      const beat = heartbeat(worker.workerId, digest, Number.MAX_SAFE_INTEGER)
      expect(yield* beat).toBe(iso((yield* now) + 60_000))
      for (let left = Date.parse(ticket.expiresAt) - (yield* now); left > 59_000; left -= 59_000) {
        yield* elapse(59)
        yield* beat
      }
      expect(yield* beat).toBe(ticket.expiresAt)
      yield* elapse(59)
      expect(yield* Effect.flip(beat)).toMatchObject({ reason: "expired" })
    }),
  )

  it.effect("an expired lease cannot be redeemed, swept or not; the job is re-queued", () =>
    Effect.gen(function* () {
      const { model, workers, jobs } = yield* setup(2, 1)
      const { worker, ticket } = yield* leased(workers[0])
      const jobId = jobs[0] ?? ""
      const body = run(ticket, model, iso(yield* now))
      yield* elapse(120)
      expect(yield* Effect.flip(submit(worker, ticket, body))).toMatchObject({ reason: "expired" })
      expect(yield* outcomes(jobId)).toEqual([])
      expect((yield* showJob(jobId)).state).toBe("leased")

      yield* Effect.all([sweep, sweep, sweep], { concurrency: "unbounded" })
      expect(yield* outcomes(jobId)).toEqual(["1 expired"])
      expect(yield* Effect.flip(submit(worker, ticket, body))).toMatchObject({ reason: "expired" })
      const second = yield* leased(workers[1])
      expect(second.ticket.jobId).toBe(jobId)
      expect(second.ticket.seeds).not.toEqual(ticket.seeds)
    }),
  )

  it.effect("after five attempts the job waits for the owner, with a record of each", () =>
    Effect.gen(function* () {
      const { workers, jobs } = yield* setup(1, 1)
      for (let i = 0; i < 4; i++) {
        const { worker, digest } = yield* leased(workers[0])
        yield* release(worker.workerId, digest, "no memory")
        expect(yield* Effect.flip(release(worker.workerId, digest, ""))).toMatchObject({
          reason: "ended",
        })
        // SPEC §4.6: not offered to this worker again for ten minutes.
        yield* elapse(599)
        expect(yield* poll(worker)).toBeNull()
        yield* elapse(1)
        resumedAt.set(worker.workerId, yield* now)
      }
      // The poll itself ends a lease of its own that ran out.
      const { worker: last } = yield* leased(workers[0])
      yield* elapse(120)
      expect(yield* poll(last)).toBeNull()
      yield* elapse(600)
      const jobId = jobs[0] ?? ""
      expect(yield* showJob(jobId)).toMatchObject({ state: "abandoned", attempts: 5 })
      expect(yield* outcomes(jobId)).toEqual([
        "1 released",
        "2 released",
        "3 released",
        "4 released",
        "5 expired",
      ])
      const [first] = yield* usageOf(jobId)
      expect(first).toMatchObject({ reason: "no memory", startedAt: null, acceptedAt: null })
      expect(first?.quantities).toMatchObject([
        { executionsRequested: 4, executionsCompleted: null, nodeCounts: { outputTokens: null } },
      ])

      // The owner allows five more; attempt numbers keep rising.
      expect(yield* requeueJob(jobId)).toMatchObject({ state: "queued", attempts: 5 })
      expect(yield* Effect.flip(requeueJob(jobId))).toMatchObject({ _tag: "OwnerError" })
      for (let i = 0; i < 5; i++) {
        const { worker } = yield* leased(workers[0])
        yield* elapse(120)
        yield* sweep
        // An expired lease counts too.
        yield* elapse(599)
        expect(yield* poll(worker)).toBeNull()
        yield* elapse(1)
        resumedAt.set(worker.workerId, yield* now)
      }
      expect(yield* showJob(jobId)).toMatchObject({ state: "abandoned", attempts: 10 })
      expect((yield* outcomes(jobId)).at(-1)).toBe("10 expired")
    }),
  )

  it.effect("a job one worker gave up on is still offered to another (SPEC §4.6)", () =>
    Effect.gen(function* () {
      const { workers } = yield* setup(2, 1)
      const { worker, digest } = yield* leased(workers[0])
      yield* release(worker.workerId, digest, "")
      expect(yield* poll(worker)).toBeNull()
      expect(yield* poll(workers[1])).not.toBeNull()
    }),
  )

  it.effect("an outage extends the leases that were live when it began (SPEC §5.5)", () =>
    Effect.gen(function* () {
      const { model, workers, jobs } = yield* setup(3, 3)
      const lapsedBefore = yield* leased(workers[0])
      yield* elapse(100)
      const beating = yield* leased(workers[1])
      yield* elapse(20)
      // Nothing runs for ten minutes. A worker may ask before the next sweep, or after it.
      const early = yield* leased(workers[2])
      yield* TestClock.adjust("10 minutes")
      const beat = (l: typeof beating) => heartbeat(l.worker.workerId, l.digest, 1)
      expect(yield* beat(early)).toBe(iso((yield* now) + 60_000))
      expect(digestOf(yield* poll(beating.worker))).toBe(beating.digest)
      const leaseOf = Effect.fnUntraced(function* (l: typeof beating) {
        const sql = yield* SqlClient.SqlClient
        const [row] = yield* sql<{ leaseExpiresAt: Date }>`
          SELECT lease_expires_at FROM tickets WHERE digest = ${l.digest}`
        return row?.leaseExpiresAt.toISOString()
      })
      yield* sweep
      // A lease already renewed does not gain the outage as well; one never accepted had 100 s left.
      expect(yield* leaseOf(early)).toBe(iso((yield* now) + 60_000))
      expect(yield* leaseOf(beating)).toBe(iso((yield* now) + 100_000))
      expect(yield* beat(beating)).toBe(iso((yield* now) + 60_000))
      const body = run(beating.ticket, model, iso(yield* now))
      expect((yield* submit(beating.worker, beating.ticket, body)).verdict).toBe("accepted")
      expect(yield* Effect.flip(beat(lapsedBefore))).toMatchObject({ reason: "expired" })
      expect((yield* Effect.forEach(jobs, outcomes)).flat().sort()).toEqual([
        "1 accepted",
        "1 expired",
      ])

      // Never past the hard expiry, however long the outage.
      yield* TestClock.adjust("7 hours")
      expect(yield* Effect.flip(beat(early))).toMatchObject({ reason: "expired" })
      yield* sweep
      expect((yield* Effect.forEach(jobs, outcomes)).flat().sort()).toEqual([
        "1 accepted",
        "1 cancelled",
        "1 expired",
      ])
    }),
  )

  it.effect("a machine that fails everything is paused, for longer each time (SPEC §4.6)", () =>
    Effect.gen(function* () {
      const { model, workers, jobs } = yield* setup(2, 5)
      const [bad, good] = workers
      if (bad === undefined || good === undefined) return
      const pause = Effect.gen(function* () {
        const [first] = yield* pausesOf(bad.workerId)
        if (first === undefined) return null
        const { failures, until } = first.pause
        return [failures, (Date.parse(until) - (yield* now)) / 1_000]
      })
      const fail = Effect.gen(function* () {
        const { digest } = yield* leased(bad)
        yield* release(bad.workerId, digest, "no memory")
        yield* elapse(1)
      })

      // Each of the three ways to fail counts.
      yield* fail
      const { ticket } = yield* leased(bad)
      yield* submit(bad, ticket, run(ticket, model, iso(yield* now)), new Uint8Array([1]))
      yield* elapse(1)
      expect(yield* pause).toBeNull()
      yield* leased(bad)
      yield* elapse(120)
      yield* sweep
      expect(yield* pause).toEqual([3, 600])

      // It gets none of the jobs that it has not touched, and the owner is told why.
      expect(yield* poll(bad)).toBeNull()
      expect((yield* showJob(jobs[4] ?? "")).reason).toBe(
        "every worker that could take it is unavailable: 1 paused because its last tickets for this model all failed, unless it was resumed in the console since",
      )
      expect(yield* poll(good)).not.toBeNull()

      // By itself it goes on, and one more failure doubles the pause.
      yield* elapse(600)
      yield* fail
      expect(yield* pause).toEqual([4, 1199])
      // Its operator resumes it: at once, and the count starts over.
      resumedAt.set(bad.workerId, yield* now)
      yield* fail
      yield* elapse(600)
      yield* fail
      expect(yield* pause).toBeNull()
      yield* elapse(600)

      // An accepted result ends the count as well.
      const { ticket: last } = yield* leased(bad)
      yield* submit(bad, last, run(last, model, iso(yield* now)))
      yield* elapse(1)
      yield* queued(model)
      yield* fail
      expect(yield* pause).toBeNull()

      // Never longer than a day.
      let longest = 0
      for (let i = 0; i < 12; i++) {
        yield* queued(model)
        yield* fail
        const [, seconds = 0] = (yield* pause) ?? []
        longest = Math.max(longest, seconds)
        yield* elapse(Math.max(seconds, 600))
      }
      expect(longest).toBe(86_399)

      // What failed long ago does not count.
      yield* elapse(31 * 86_400)
      yield* queued(model)
      yield* fail
      expect(yield* pause).toBeNull()
    }),
  )

  it.effect("a broken model stops no machine's other models (SPEC §4.6)", () =>
    Effect.gen(function* () {
      const { model: broken, workers } = yield* setup(2, 0)
      const sound = newModel()
      yield* addModel(file(sound))
      for (let i = 0; i < 4; i++) yield* queued(broken)
      const both = Effect.fnUntraced(function* (worker: TestWorker) {
        const ad = worker.advertisement(iso(yield* now))
        const modelSpecs = [digestOf(broken), digestOf(sound)]
        return yield* ticketFor(worker.workerId, { ...ad, modelSpecs })
      })
      for (const worker of workers)
        for (let i = 0; i < 3; i++) {
          const ticket = yield* both(worker)
          expect(ticket?.modelSpecDigest).toBe(digestOf(broken))
          yield* release(worker.workerId, digestOf(ticket), "it does not load")
          yield* elapse(1)
        }
      for (const worker of workers) {
        expect(yield* both(worker)).toBeNull()
        const { digest, name } = { digest: digestOf(broken), name: broken.name }
        expect((yield* pausesOf(worker.workerId)).map((p) => p.pause)).toEqual([
          { model: { digest, name }, failures: 3, until: expect.any(String) },
        ])
        const job = yield* queued(sound)
        expect((yield* both(worker))?.jobId).toBe(job)
      }
    }),
  )

  it.effect(
    "what is not the machine's fault rests the job, but does not pause it (SPEC §4.6)",
    () =>
      Effect.gen(function* () {
        const { workers, jobs } = yield* setup(1, 4)
        const reasons = [...Object.values(BLAMELESS), BLAMELESS.input]
        for (const reason of reasons) {
          const { worker, digest } = yield* leased(workers[0])
          yield* release(worker.workerId, digest, reason)
          yield* elapse(1)
        }
        expect(yield* pausesOf(workers[0]?.workerId ?? "")).toEqual([])
        // It had each job once, and gets none of them again yet.
        expect((yield* Effect.forEach(jobs, outcomes)).flat()).toEqual(Array(4).fill("1 released"))
        expect(yield* poll(workers[0])).toBeNull()
        yield* elapse(600)
        expect(yield* poll(workers[0])).not.toBeNull()
      }),
  )

  it.effect(
    "an outage of storage abandons no job, and the owner is told why it goes round (SPEC §4.6)",
    () =>
      Effect.gen(function* () {
        const { workers, jobs } = yield* setup(3, 1)
        const jobId = jobs[0] ?? ""
        for (let i = 0; i < 9; i++) {
          const { worker, digest } = yield* leased(workers[i % 3])
          yield* release(worker.workerId, digest, i < 8 ? BLAMELESS.upload : BLAMELESS.input)
          yield* elapse(300)
        }
        expect(yield* showJob(jobId)).toMatchObject({
          state: "queued",
          attempts: 9,
          reason: expect.stringMatching(
            /\. It came back 9 times through no fault of a worker, the last time because of this: could not fetch an input$/,
          ),
        })
        // It still stops after five that count.
        yield* elapse(600)
        for (const worker of [...workers, ...workers].slice(0, 5)) {
          const { digest } = yield* leased(worker)
          yield* release(worker.workerId, digest, "no memory")
          yield* elapse(601)
        }
        expect(yield* showJob(jobId)).toMatchObject({ state: "abandoned", attempts: 14 })
      }),
  )

  it.effect("noting the end of an outage does not deadlock with polls (SPEC §5.5)", () =>
    Effect.gen(function* () {
      const { workers } = yield* setup(6, 6)
      for (let round = 0; round < 25; round++) {
        yield* Effect.forEach(workers, (worker) => leased(worker), { concurrency: "unbounded" })
        yield* TestClock.adjust("7 hours")
        yield* Effect.all([keepAlive, ...workers.map(poll), keepAlive], {
          concurrency: "unbounded",
          discard: true,
        })
        yield* sweep
        const sql = yield* SqlClient.SqlClient
        yield* sql`UPDATE jobs SET attempt_limit = attempts + 5, state = 'queued'
          WHERE state = 'abandoned'`
      }
    }),
  )

  it.effect("tickets that ran out while the node was down pause nobody (SPEC §4.6, §5.5)", () =>
    Effect.gen(function* () {
      const { workers, jobs } = yield* setup(1, 1)
      for (let i = 0; i < 4; i++) {
        const { worker, digest } = yield* leased(workers[0])
        yield* heartbeat(worker.workerId, digest, 1)
        yield* TestClock.adjust("7 hours")
        // The worker may ask before the coordinator notes that it is up again, or after that and
        // before the sweep, or after both: it gets the same job again.
        if (i % 3 === 1) yield* keepAlive
        if (i % 3 === 2) yield* sweep
      }
      expect(yield* outcomes(jobs[0] ?? "")).toEqual(["1 cancelled", "2 cancelled", "3 cancelled"])
    }),
  )

  it.effect("tokens the worker left out are unknown, not zero (SPEC §6.7)", () =>
    Effect.gen(function* () {
      const { model, workers, jobs } = yield* setup(1, 1)
      const { worker, ticket } = yield* leased(workers[0])
      const body = run(ticket, model, iso(yield* now))
      const failed = body.executions.map((e, i) =>
        i > 0
          ? e
          : {
              ...e,
              output: "",
              rawOutput: "",
              error: "out of memory",
              finishReason: "error" as const,
              tokens: { ids: [], logprobs: [], top: [] },
            },
      )
      yield* submit(worker, ticket, { ...body, executions: failed })
      const [record] = yield* usageOf(jobs[0] ?? "")
      expect(record?.quantities).toMatchObject([
        { executionsCompleted: 3, nodeCounts: { outputTokens: null } },
      ])
    }),
  )

  it.effect("accepts an honest result and keeps the bytes it checked (SPEC §5.2, §5.3)", () =>
    Effect.gen(function* () {
      const { model, workers, jobs } = yield* setup(1, 1)
      const { worker, ticket } = yield* leased(workers[0])
      const honest = run(ticket, model, iso(yield* now))
      // The worker lies about what it is owed, and leaves one number out.
      const body: ResultBody = {
        ...honest,
        executions: honest.executions.map((e, i) => ({
          ...e,
          usage: {
            promptTokens: i === 0 ? null : 10,
            cachedPromptTokens: 0,
            completionTokens: 1_000_000,
            reasoningTokens: 0,
          },
        })),
      }
      const receipt = yield* submit(worker, ticket, body)
      expect(receipt).toMatchObject({ verdict: "accepted", failedCheck: null, reason: null })
      expect(receipt.checks).toEqual(INTAKE_CHECKS)
      expect(verifyObject(coordinator.publicKey, receipt)).toBe(true)

      const store = yield* ArtifactStore
      yield* store.put(keys.incoming(digestOf(ticket)), new Uint8Array([1]))
      const { bytes, digest } = encodeResult(body)
      expect(Buffer.from(yield* store.get(keys.result(digest), 1e6)).equals(bytes)).toBe(true)

      const jobId = jobs[0] ?? ""
      expect(yield* showJob(jobId)).toMatchObject({
        state: "accepted",
        attempts: 1,
        receipts: [receipt],
      })
      const tokens = honest.executions.reduce((n, e) => n + e.tokens.ids.length, 0)
      const [record, ...more] = yield* usageOf(jobId)
      expect(more).toEqual([])
      expect(record).toMatchObject({
        outcome: "accepted",
        reason: null,
        acceptedAt: receipt.receivedAt,
        startedAt: body.header.startedAt,
      })
      expect(record?.quantities).toEqual([
        {
          purpose: "requested",
          executionsRequested: 4,
          executionsCompleted: 4,
          executionsTruncated: 0,
          workerCounts: {
            inputTokens: null,
            cachedInputTokens: 0,
            outputTokens: 4_000_000,
            reasoningTokens: 0,
            computeSeconds: 1,
          },
          nodeCounts: {
            inputTokens: null,
            cachedInputTokens: null,
            outputTokens: tokens,
            reasoningTokens: null,
            computeSeconds: null,
          },
        },
      ])

      const sql = yield* SqlClient.SqlClient
      const [logged] = yield* rowsOf(LogEntryRow)(
        sql`SELECT * FROM log_entries WHERE index = ${receipt.logIndex}`,
      )
      expect(logged?.entry).toMatchObject({
        type: "receipt",
        payload: { receiptDigest: digestOf(receipt), verdict: "accepted" },
      })
    }),
  )

  const header = (over: Partial<ResultHeader>) => (body: ResultBody) => ({
    ...body,
    header: { ...body.header, ...over },
  })
  const first = (change: (e: Execution) => Partial<Execution>) => (body: ResultBody) => ({
    ...body,
    executions: body.executions.map((e, i) => (i === 0 ? { ...e, ...change(e) } : e)),
  })
  const other = "cd".repeat(32)
  const profile = { chip: "x", cpuCores: 1, memoryBytes: 1, gpus: [], os: "x" }
  const noTiming = {
    timeToFirstTokenMs: null,
    prefillTokensPerSecond: null,
    decodeTokensPerSecond: null,
    wallTimeMs: 1,
  }
  const cheats: ReadonlyArray<
    readonly [string, (typeof INTAKE_CHECKS)[number], (body: ResultBody) => ResultBody]
  > = [
    ["another ticket", "body", header({ ticketDigest: other })],
    ["another job", "body", header({ jobId: "00000000-0000-4000-8000-000000000001" })],
    ["another model spec", "body", header({ modelSpecDigest: other })],
    ["another worker", "body", header({ workerId: "0123456789ab" })],
    ["other hardware", "body", header({ hardwareId: hardwareIdOf(profile) })],
    ["another hardware profile", "body", header({ hardwareProfile: profile })],
    ["another runtime", "runtime", header({ runtime: { ...FAKE_RUNTIME, artifactDigest: other } })],
    ["other weights", "runtime", header({ weightsDigests: [other] })],
    ["another seed", "executions", first((e) => ({ seed: e.seed === 1 ? 2 : 1 }))],
    ["another request", "executions", first(() => ({ requestDigest: other }))],
    ["an input not asked for", "executions", first(() => ({ inputDigest: other }))],
    ["a sample not asked for", "executions", first(() => ({ sample: 2 }))],
    [
      "a repeated execution",
      "executions",
      (b) => ({
        ...b,
        executions: b.executions.map((e, i) => (i === 1 ? (b.executions[0] ?? e) : e)),
      }),
    ],
    ["a missing execution", "executions", (b) => ({ ...b, executions: b.executions.slice(1) })],
    [
      "an email in an error",
      "privacy",
      first(() => ({ finishReason: "error", error: "ask someone@gmail.com" })),
    ],
    ["a start before the lease", "timing", header({ startedAt: "1969-01-01T00:00:00.000Z" })],
    ["an end in the future", "timing", header({ finishedAt: "2099-01-01T00:00:00.000Z" })],
    ["no timing", "timing", first(() => ({ timing: noTiming }))],
    ["no tokens", "timing", first(() => ({ tokens: { ids: [], logprobs: [], top: [] } }))],
  ]
  for (const [name, check, change] of cheats)
    it.effect(`rejects ${name} at check \`${check}\` and re-queues the job`, () =>
      Effect.gen(function* () {
        const { model, workers, jobs } = yield* setup(1, 1)
        const { worker, ticket } = yield* leased(workers[0])
        const body = change(run(ticket, model, iso(yield* now)))
        const receipt = yield* submit(worker, ticket, body)
        expect(receipt).toMatchObject({ verdict: "rejected", failedCheck: check })
        expect(receipt.checks).toEqual(INTAKE_CHECKS.slice(0, INTAKE_CHECKS.indexOf(check)))
        const jobId = jobs[0] ?? ""
        expect(yield* showJob(jobId)).toMatchObject({ state: "queued", receipts: [receipt] })
        expect(yield* submit(worker, ticket, body)).toEqual(receipt)
        expect(yield* outcomes(jobId)).toEqual(["1 rejected"])
        const store = yield* ArtifactStore
        expect(yield* Effect.flip(store.get(keys.result(receipt.resultDigest), 1e6))).toMatchObject(
          { _tag: "ObjectNotFound" },
        )
      }),
    )

  it.effect("rejects bytes that are not the envelope's, or not a result", () =>
    Effect.gen(function* () {
      const { model, workers } = yield* setup(1, 1)
      const other = { ...model, name: "other" }
      for (const forge of [
        () => new TextEncoder().encode("not a result\n"),
        (t: Ticket) => encodeResult(run(t, other, t.issuedAt)).bytes,
      ]) {
        const { worker, ticket } = yield* leased(workers[0])
        const body = run(ticket, model, iso(yield* now))
        const receipt = yield* submit(worker, ticket, body, forge(ticket))
        expect(receipt).toMatchObject({ verdict: "rejected", failedCheck: "body" })
        yield* elapse(600)
      }
    }),
  )

  it.effect("a body broken at its end fails check 4, whatever its first execution did", () =>
    Effect.gen(function* () {
      const { model, workers } = yield* setup(1, 1)
      const { worker, ticket } = yield* leased(workers[0])
      const body = first(() => ({ requestDigest: other }))(run(ticket, model, iso(yield* now)))
      const cut = encodeResult(body).bytes.subarray(0, -1)
      const receipt = yield* submit(worker, ticket, body, cut)
      expect(receipt).toMatchObject({ failedCheck: "body", reason: "last line has no newline" })
    }),
  )

  it.effect("rejects an execution already accepted under another ticket (SPEC §4.6)", () =>
    Effect.gen(function* () {
      const { model, workers } = yield* setup(2, 2)
      const a = yield* leased(workers[0])
      yield* submit(a.worker, a.ticket, run(a.ticket, model, iso(yield* now)))
      const b = yield* leased(workers[1])
      const body = run(b.ticket, model, iso(yield* now))
      // Fresh seeds make an honest collision impossible, so plant one.
      const sql = yield* SqlClient.SqlClient
      yield* sql`INSERT INTO executions ${sql.insert({
        digest: digestOf(body.executions[3]),
        ticketId: a.ticket.ticketId,
        inputDigest: other,
        sample: 0,
      })}`
      const receipt = yield* submit(b.worker, b.ticket, body)
      expect(receipt).toMatchObject({ verdict: "rejected", failedCheck: "replay" })
      expect(yield* outcomes(b.ticket.jobId)).toEqual(["1 rejected"])
    }),
  )

  it.effect("refuses anyone but the ticket's holder, and changes nothing (SPEC §5.3)", () =>
    Effect.gen(function* () {
      const { model, workers, jobs } = yield* setup(2, 1)
      const { worker, ticket } = yield* leased(workers[0])
      const thief = workers[1]
      if (thief === undefined) return
      const body = run(ticket, model, iso(yield* now))
      expect(yield* Effect.flip(submit(thief, ticket, body))).toMatchObject({ reason: "unknown" })
      // The thief's envelope, sent as if by the holder.
      const forged = { ...worker, envelope: thief.envelope }
      expect(yield* Effect.flip(submit(forged, ticket, body))).toMatchObject({
        reason: "bad-signature",
      })
      expect(yield* showJob(jobs[0] ?? "")).toMatchObject({ state: "leased", receipts: [] })

      yield* revoke(worker.workerId)
      expect(yield* Effect.flip(submit(worker, ticket, body))).toMatchObject({
        reason: "revoked-key",
      })
      expect(yield* Effect.flip(poll(worker))).toMatchObject({ reason: "revoked-key" })
      expect(yield* outcomes(jobs[0] ?? "")).toEqual([])
    }),
  )

  it.effect("repeating a finalize returns the first receipt and records nothing (SPEC §6.8)", () =>
    Effect.gen(function* () {
      const { model, workers, jobs } = yield* setup(1, 1)
      const { worker, ticket } = yield* leased(workers[0])
      const body = run(ticket, model, iso(yield* now))
      const results = yield* Effect.all(
        Array.from({ length: 4 }, () => submit(worker, ticket, body)),
        { concurrency: "unbounded" },
      )
      const [receipt] = results
      expect(receipt?.verdict).toBe("accepted")
      yield* elapse(7 * 3600)
      results.push(yield* submit(worker, ticket, body))
      for (const again of results) expect(digestOf(again)).toBe(digestOf(receipt))
      const other = { ...body, executions: body.executions.slice(1) }
      expect(yield* Effect.flip(submit(worker, ticket, other))).toMatchObject({ reason: "ended" })
      expect((yield* showJob(jobs[0] ?? "")).receipts.length).toBe(1)
      expect(yield* outcomes(jobs[0] ?? "")).toEqual(["1 accepted"])
    }),
  )

  /** Runs `during` while another transaction holds what `lock` takes. */
  const whileLocked = Effect.fnUntraced(function* <A, E, R, E2, R2>(
    lock: Effect.Effect<unknown, E, R>,
    during: (release: Effect.Effect<void>) => Effect.Effect<A, E2, R2>,
  ) {
    const sql = yield* SqlClient.SqlClient
    const [held, done] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    const holder = yield* sql
      .withTransaction(
        lock.pipe(
          Effect.andThen(Deferred.succeed(held, undefined)),
          Effect.andThen(Deferred.await(done)),
        ),
      )
      .pipe(Effect.forkChild)
    yield* Effect.raceFirst(Deferred.await(held), Fiber.join(holder))
    const release = Deferred.succeed(done, undefined).pipe(
      Effect.andThen(Fiber.await(holder)),
      Effect.asVoid,
    )
    return yield* during(release).pipe(Effect.ensuring(release))
  })
  /** Until some transaction of this database waits for a lock. */
  const someoneWaits = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    while (
      (yield* sql`SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`).length === 0
    )
      yield* Effect.promise(() => new Promise((r) => setTimeout(r, 10)))
  })
  const submitting = Effect.fnUntraced(function* () {
    const { model, workers, jobs } = yield* setup(1, 1)
    const { worker, ticket } = yield* leased(workers[0])
    const body = run(ticket, model, iso(yield* now))
    return { worker, jobId: jobs[0] ?? "", submit: Effect.exit(submit(worker, ticket, body)) }
  })
  const endedOnce = Effect.fnUntraced(function* (jobId: string, outcome: "accepted" | "expired") {
    yield* sweep
    expect(yield* outcomes(jobId)).toEqual([`1 ${outcome}`])
    expect((yield* showJob(jobId)).receipts.length).toBe(outcome === "accepted" ? 1 : 0)
  })

  it.effect("a sweep during the final step of a submission leaves its ticket alone", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const { jobId, submit } = yield* submitting()
      // The log is what a submission locks after its ticket.
      const submitted = yield* whileLocked(
        sql`LOCK TABLE log_entries IN EXCLUSIVE MODE`,
        (release) =>
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(submit)
            yield* someoneWaits
            yield* elapse(120)
            yield* sweep
            expect(yield* outcomes(jobId)).toEqual([])
            yield* release
            return yield* Fiber.join(fiber)
          }),
      )
      expect(submitted).toMatchObject({ _tag: "Success", value: { verdict: "accepted" } })
      yield* endedOnce(jobId, "accepted")
    }),
  )

  it.effect("a submission whose lease is swept before its final step is refused", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const { worker, jobId, submit } = yield* submitting()
      // The worker is what it locks first, after its upload was examined under a live ticket.
      const submitted = yield* whileLocked(
        sql`SELECT 1 FROM workers WHERE id = ${worker.workerId} FOR UPDATE`,
        (release) =>
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(submit)
            yield* someoneWaits
            yield* elapse(120)
            yield* sweep
            expect(yield* outcomes(jobId)).toEqual(["1 expired"])
            yield* release
            return yield* Fiber.join(fiber)
          }),
      )
      if (submitted._tag !== "Failure") throw new Error("an expired ticket was accepted")
      expect(Cause.squash(submitted.cause)).toMatchObject({
        _tag: "TicketNotLive",
        reason: "expired",
      })
      yield* endedOnce(jobId, "expired")
    }),
  )

  it.effect("finalize racing the sweep: exactly one of them ends the ticket", () =>
    Effect.gen(function* () {
      // Unsteered, for the orders nobody thought of. Which of them wins is up to the machine.
      for (let i = 0; i < 30; i++) {
        const { jobId, submit } = yield* submitting()
        const [submitted] = yield* Effect.all(
          [
            submit,
            // The lease runs out at some point during the submission.
            Effect.promise(() => new Promise((r) => setTimeout(r, i * 2))).pipe(
              Effect.andThen(elapse(120)),
              Effect.andThen(sweep),
            ),
          ],
          { concurrency: "unbounded" },
        )
        yield* endedOnce(jobId, submitted._tag === "Success" ? "accepted" : "expired")
      }
    }),
  )

  /** The store dates objects by the real clock, so these say when they look by that one. */
  const DAY = 24 * 3600 * 1_000
  const uploaded = Effect.fnUntraced(function* (digest: string) {
    const store = yield* ArtifactStore
    return (yield* Effect.exit(store.get(keys.incoming(digest), 2 ** 20)))._tag === "Success"
  })

  it.effect("deletes an upload 7 days after it, if its ticket ended with nothing accepted", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore
      const { model, workers } = yield* setup(5, 5)
      const all = yield* Effect.forEach(workers, leased)
      const [accepted, rejected, expired, released, live] = all
      if (!accepted || !rejected || !expired || !released || !live) throw new Error("no tickets")
      const body = run(accepted.ticket, model, iso(yield* now))
      const wrong = run(rejected.ticket, model, iso(yield* now))
      for (const { digest } of all) yield* store.put(keys.incoming(digest), new Uint8Array(3))
      yield* submit(accepted.worker, accepted.ticket, body)
      yield* submit(rejected.worker, rejected.ticket, { ...wrong, executions: [] })
      yield* release(released.worker.workerId, released.digest, "test")
      yield* elapse(100)
      yield* heartbeat(live.worker.workerId, live.digest, 0)
      yield* elapse(30)
      yield* sweep
      // Of no ticket this node knows, as after an older backup of Postgres was restored.
      const unknown = digestOf("no ticket")
      yield* store.put(keys.incoming(unknown), new Uint8Array(3))
      yield* store.put("incoming/notes.txt", new Uint8Array(3))
      const digests = [...all.map((t) => t.digest), unknown]
      const kept = Effect.forEach(digests, uploaded)

      const written = Date.now()
      yield* deleteOrphans(written + 7 * DAY - 60_000)
      expect(yield* kept).toEqual([true, true, true, true, true, true])
      yield* deleteOrphans(written + 7 * DAY + 60_000)
      expect(yield* kept).toEqual([true, false, false, false, true, true])
      expect((yield* store.get("incoming/notes.txt", 9)).length).toBe(3)
      const result = yield* store.get(keys.result(encodeResult(body).digest), 2 ** 20)
      expect(digestBytes(result)).toBe(encodeResult(body).digest)
    }),
  )

  it.effect("goes on past a page with nothing old in it, to the last one", () =>
    Effect.gen(function* () {
      const { workers } = yield* setup(5, 5)
      const all = yield* Effect.forEach(workers, leased)
      for (const { worker, digest } of all) yield* release(worker.workerId, digest, "test")
      const digests = all.map((t) => t.digest).sort()
      const at = 30 * DAY
      // Pages of two: both new, one of each, one old. The real store dates everything today.
      const objects = digests.map((digest, i) => ({
        key: keys.incoming(digest),
        modified: i === 3 || i === 4 ? 0 : at,
      }))
      const deleted: Array<string> = []
      let calls = 0
      const store = {
        ...(yield* ArtifactStore),
        list: (_prefix: string, after: string, limit = 1_000) =>
          Effect.sync(() => {
            if (++calls > 10) throw new Error("it asks for the same page again and again")
            return objects.filter((o) => o.key > after).slice(0, limit)
          }),
        delete: (key: string) => Effect.sync(() => void deleted.push(key)),
      }
      yield* deleteOrphans(at, 2).pipe(Effect.provideService(ArtifactStore, store))
      expect(deleted).toEqual(objects.slice(3).map((o) => o.key))
    }),
  )

  it.effect("keeps an upload whose acceptance waits for its turn or is under way", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const store = yield* ArtifactStore
      const { turn, byWorker } = yield* Intake
      const { model, workers } = yield* setup(1, 1)
      const { worker, ticket, digest } = yield* leased(workers[0])
      const body = run(ticket, model, iso(yield* now))
      const longAfter = Date.now() + 30 * DAY
      const submitted = yield* whileLocked(
        sql`LOCK TABLE log_entries IN EXCLUSIVE MODE`,
        (release) =>
          Effect.gen(function* () {
            // Before the coordinator has read the upload: the only copy there is.
            const fiber = yield* turn.withPermit(
              Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(submit(worker, ticket, body))
                while (!(yield* FiberMap.has(byWorker, worker.workerId)))
                  yield* Effect.promise(() => new Promise((r) => setTimeout(r, 10)))
                yield* deleteOrphans(longAfter)
                expect(yield* uploaded(digest)).toBe(true)
                return fiber
              }),
            )
            // Checked, and about to be accepted.
            yield* someoneWaits
            yield* deleteOrphans(longAfter)
            expect(yield* uploaded(digest)).toBe(true)
            yield* release
            return yield* Fiber.join(fiber)
          }),
      )
      expect(submitted.verdict).toBe("accepted")
      yield* deleteOrphans(longAfter)
      const result = yield* store.get(keys.result(submitted.resultDigest), 2 ** 20)
      expect(digestBytes(result)).toBe(encodeResult(body).digest)
    }),
  )

  it.effect("concurrent appends leave one unbroken chain (SPEC §6.6)", () =>
    Effect.gen(function* () {
      yield* Effect.forEach(
        Array.from({ length: 20 }, (_, i) => digestOf(`build ${i}`)),
        (digest) => addRuntime("other", digest),
        { concurrency: "unbounded" },
      )
      const sql = yield* SqlClient.SqlClient
      const rows = yield* rowsOf(LogEntryRow)(sql`SELECT * FROM log_entries ORDER BY index`)
      const entries = rows.map((r) => r.entry)
      expect(verifyLogChain(entries)).toBe(true)
      expect(entries[0]).toMatchObject({
        type: "coordinator-key",
        payload: { keyId: coordinator.keyId },
      })
    }),
  )
})
