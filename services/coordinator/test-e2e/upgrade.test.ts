/** A node that worked before the contracts changed, after `migrate`: what its owner and operators see. */
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeServices } from "@effect/platform-node"
import { expect, it } from "@effect/vitest"
import { ArtifactStore } from "@schwartz/artifact-store"
import { digestOf, generateKeyPair, signObject } from "@schwartz/contracts"
import { CurrentOperator } from "@schwartz/contracts/console"
import { fakeJobFile, fakeModelSpec } from "@schwartz/contracts/fixtures"
import { layerDatabase, migrate } from "@schwartz/db-schema"
import { makeTestDatabase } from "@schwartz/db-schema/testing"
import { seedOldNode } from "@schwartz/db-schema/testing-old-node"
import { ConfigProvider, Effect, Layer, Logger } from "effect"
import { SqlClient } from "effect/sql"
import { logCoordinatorKey } from "../src/log.ts"
import { CoordinatorKey, iso, Settings } from "../src/node.ts"
import {
  addJob,
  addModel,
  addRuntime,
  requeueJob,
  showJob,
  usageOf,
  warnOfBuildsWithoutFamily,
} from "../src/owner.ts"
import { heartbeat, modelsFor, sweep, ticketFor } from "../src/tickets.ts"
import { jobs, tickets, workers } from "../src/views.ts"
import { s3 } from "./support.ts"

const coordinator = generateKeyPair()
const config = (values: object) => ConfigProvider.layer(ConfigProvider.fromUnknown(values))
const Live = Layer.unwrap(
  Effect.map(makeTestDatabase, (DATABASE_URL) =>
    Layer.mergeAll(
      layerDatabase.pipe(Layer.provide(config({ DATABASE_URL }))),
      NodeServices.layer,
      Layer.succeed(CoordinatorKey, coordinator),
      ArtifactStore.layer.pipe(Layer.provide(config(s3))),
      Settings.layer.pipe(Layer.provide(config({}))),
    ),
  ),
)
const directory = mkdtempSync(join(tmpdir(), "coordinator-upgrade-"))
const file = (value: unknown) => {
  const path = join(directory, `${digestOf(value)}.json`)
  writeFileSync(path, JSON.stringify(value))
  return path
}

it.live("history stays readable, old jobs say what to do, and the same worker gets new ones", () =>
  Effect.gen(function* () {
    yield* (yield* ArtifactStore).createBucket
    const old = yield* seedOldNode(coordinator)
    yield* migrate
    yield* logCoordinatorKey
    yield* sweep
    const warned: Array<string> = []
    const capture = Logger.layer([Logger.make(({ message }) => void warned.push(String(message)))])
    const warn = warnOfBuildsWithoutFamily.pipe(Effect.provide(capture))
    yield* warn
    expect(warned).toHaveLength(2)
    for (const digest of [old.unnamedBuild, old.disputedBuild]) {
      expect(warned.join()).toContain(`run \`runtime add <family> ${digest}\``)
      yield* addRuntime("fake", digest)
    }
    yield* warn
    expect(warned).toHaveLength(2)

    // Whoever still names an old ticket hears that it is over, as for any other.
    for (const [i, { digest }] of [old.done, old.live].entries())
      expect(yield* Effect.flip(heartbeat(old.workers[i]?.id ?? "", digest, 0))).toMatchObject({
        _tag: "TicketNotLive",
        reason: "ended",
      })

    const operatorId = old.live.ticket.operatorId
    const as = (role: "owner" | "operator") =>
      Effect.provideService(CurrentOperator, { handle: "alice", role, operatorId })
    const states = (yield* tickets.pipe(as("operator"))).map((t) => [t.state, t.model.name])
    expect(states.toSorted()).toEqual([
      ["accepted", "fake-model"],
      ["cancelled", "fake-model"],
    ])
    expect(yield* workers.pipe(as("operator"))).toMatchObject([
      { currentTicket: null, advertisement: { models: [{}, {}] } },
      { currentTicket: null, advertisement: { models: [{}, {}] } },
    ])
    const why = expect.stringContaining("old format")
    const listed = new Map((yield* jobs).map((j) => [j.requesterReference, [j.state, j.reason]]))
    expect(listed).toEqual(
      new Map([
        ["old-accepted", ["accepted", null]],
        ["old-leased", ["abandoned", why]],
        ["old-queued", ["abandoned", why]],
        ["old-abandoned", ["abandoned", why]],
      ]),
    )
    // Its grades stay in the database, but the node no longer shows any (SPEC §3.5).
    expect(yield* showJob(old.jobs.accepted)).toEqual({
      jobId: old.jobs.accepted,
      state: "accepted",
      attempts: 1,
      reason: null,
      receipts: [old.receipt],
    })
    expect(yield* usageOf(old.jobs.leased)).toMatchObject([{ outcome: "cancelled" }])

    // Nothing can put an old job back in the queue, where it would stay forever.
    expect(yield* Effect.flip(requeueJob(old.jobs.queued))).toMatchObject({ _tag: "OwnerError" })
    const onOld = { ...fakeJobFile, modelSpecDigest: digestOf(old.specs[0]) }
    expect(yield* Effect.flip(addJob(file(onOld)))).toMatchObject({ message: why })
    expect(yield* modelsFor([old.build])).toEqual([])

    // The model added again, as one spec for both old ones, runs on the build that was registered.
    const { modelSpecDigest } = yield* addModel(file(fakeModelSpec))
    const { jobId } = yield* addJob(file({ ...fakeJobFile, requesterReference: "new" }))
    expect((yield* showJob(jobId)).reason).toBe("no worker holds this model")
    // The node keeps no answers, and a job that was queued with some still runs.
    const sql = yield* SqlClient.SqlClient
    expect(yield* sql`SELECT DISTINCT scorer FROM job_items WHERE job_id = ${jobId}`).toEqual([
      { scorer: {} },
    ])
    yield* sql`UPDATE job_items SET scorer = '{"kind":"exact-match","expected":"4"}'
      WHERE job_id = ${jobId}`
    const [worker] = old.workers
    const ad = signObject(worker.pair, {
      kind: "advertisement",
      workerId: worker.id,
      hardwareClass: "test-cpu",
      runtimeBuilds: [old.build],
      modelSpecs: [modelSpecDigest],
      region: "ZZ",
      availability: { status: "online" },
      maxMemoryForJobs: 1,
      signedAt: iso(Date.now()),
    })
    expect(yield* ticketFor(worker.id, ad)).toMatchObject({ jobId, maxTokens: 64 })
  }).pipe(Effect.provide(Live), Effect.scoped),
)
