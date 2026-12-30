/** For `test-e2e/` suites: a node's database as migration 1 left it, with work of every kind in it. */
import { randomUUID } from "node:crypto"
import { NodeServices } from "@effect/platform-node"
import { PgMigrator } from "@effect/sql-pg"
import {
  digestOf,
  type EnrollmentRecord,
  fingerprintWordsOf,
  generateKeyPair,
  hardwareIdOf,
  type KeyPair,
  type LogEntry,
  type LogEvent,
  nextLogEntry,
  signObject,
  workerIdOf,
} from "@schwartz/contracts"
import {
  FAKE_RUNTIME,
  FAKE_WORKER_BUILD,
  fakeJobFile,
  fakeModelSpec,
} from "@schwartz/contracts/fixtures"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import init from "./migrations/0001-init.ts"

const at = "2027-01-02T03:04:05.678Z"
const hex = () => digestOf(randomUUID())

/** A model spec as it was: with the limit, the builds and the sources in its digest. */
const oldSpec = (maxTokens: number, runtimeBuilds: ReadonlyArray<string>) => ({
  ...fakeModelSpec,
  maxTokens,
  runtimeBuilds,
  weightsSources: [
    {
      digest: fakeModelSpec.weightsDigests[0],
      size: 1_234,
      url: "https://example.org/model.gguf",
    },
  ],
})

/**
 * Applies migration 1 to an empty database and fills it: one accepted job, one that a worker is
 * running, one that waits and one that ran out of attempts, on two specs of the same model.
 */
export const seedOldNode = Effect.fnUntraced(function* (coordinator: KeyPair) {
  yield* PgMigrator.run({ loader: PgMigrator.fromRecord({ "1_init": init }) }).pipe(
    Effect.provide(NodeServices.layer),
  )
  const sql = yield* SqlClient.SqlClient
  const json = (value: unknown) => JSON.stringify(value)

  let last: LogEntry | null = null
  const log = Effect.fnUntraced(function* (event: LogEvent) {
    const entry: LogEntry = nextLogEntry(last, event, at)
    last = entry
    yield* sql`INSERT INTO log_entries ${sql.insert({ entry: json(entry) })}`
    return entry.index
  })
  const { publicKey, keyId } = coordinator
  yield* log({ type: "coordinator-key", payload: { publicKey, keyId } })

  const build = FAKE_RUNTIME.artifactDigest
  const unnamedBuild = hex()
  /** Named by specs of two families. */
  const disputedBuild = hex()
  for (const digest of [build, unnamedBuild, disputedBuild]) {
    yield* sql`INSERT INTO runtime_builds ${sql.insert({ digest, addedAt: at })}`
    yield* log({ type: "runtime-build-added", payload: { digest } })
  }
  const specs = [oldSpec(64, [build]), oldSpec(128, [build, disputedBuild])] as const
  const otherFamily = { ...oldSpec(64, [disputedBuild]), runtimeFamily: "other" }
  for (const spec of [...specs, otherFamily]) {
    const digest = digestOf(spec)
    yield* sql`INSERT INTO model_specs ${sql.insert({ digest, spec: json(spec), addedAt: at })}`
    yield* log({ type: "model-spec-added", payload: { digest } })
  }

  const operatorId = randomUUID()
  yield* sql`INSERT INTO operators ${sql.insert({ id: operatorId, handle: "alice", admittedAt: at })}`
  const hardwareProfile = { chip: "c", cpuCores: 1, memoryBytes: 1, gpus: [], os: "o" }
  const addWorker = Effect.gen(function* () {
    const pair = generateKeyPair()
    const id = workerIdOf(pair.keyId)
    const enrollment: EnrollmentRecord = signObject(coordinator, {
      kind: "enrollment",
      workerId: id,
      operatorHandle: "alice",
      machinePublicKey: pair.publicKey,
      machineKeyId: pair.keyId,
      platform: "linux",
      hardwareProfile,
      hardwareId: hardwareIdOf(hardwareProfile),
      hardwareClass: "test-cpu",
      workerBuild: FAKE_WORKER_BUILD,
      attestation: { tier: "none" },
      fingerprintWords: fingerprintWordsOf(pair.keyId),
      calibration: null,
      operatorApproval: null,
      enrolledAt: at,
      coordinatorKeyId: keyId,
    })
    const advertisement = signObject(pair, {
      kind: "advertisement",
      workerId: id,
      hardwareClass: "test-cpu",
      runtimeBuilds: [build],
      modelSpecs: specs.map((s) => digestOf(s)),
      region: "ZZ",
      availability: { status: "online" },
      maxMemoryForJobs: 1,
      signedAt: at,
    })
    yield* sql`INSERT INTO workers ${sql.insert({
      id,
      operatorId,
      machineKeyId: pair.keyId,
      supplierAccount: "alice",
      enrollment: json(enrollment),
      advertisement: json(advertisement),
      lastSeenAt: at,
    })}`
    yield* log({ type: "worker-enrolled", payload: enrollment })
    return { id, pair }
  })
  const workers = [yield* addWorker, yield* addWorker] as const

  const addJob = Effect.fnUntraced(function* (
    spec: (typeof specs)[number],
    state: "queued" | "leased" | "accepted" | "abandoned",
    attempts: number,
  ) {
    const id = randomUUID()
    yield* sql`INSERT INTO jobs ${sql.insert({
      id,
      requester: "owner",
      requesterReference: `old-${state}`,
      workload: "eval",
      purpose: "requested",
      modelSpecDigest: digestOf(spec),
      release: json(fakeJobFile.release),
      requiresAttestation: "none",
      samples: 2,
      tokenLimit: spec.maxTokens,
      deadline: null,
      serviceClass: "interruptible",
      state,
      attempts,
      queuedAt: at,
    })}`
    for (const [position, item] of fakeJobFile.items.entries())
      yield* sql`INSERT INTO job_items ${sql.insert({
        jobId: id,
        position,
        itemKey: item.key,
        inputDigest: digestOf(item.input),
        scorer: json({ kind: "exact-match", expected: ["tangerine", "4"][position] }),
      })}`
    return id
  })
  const jobs = {
    accepted: yield* addJob(specs[0], "accepted", 1),
    leased: yield* addJob(specs[1], "leased", 1),
    queued: yield* addJob(specs[1], "queued", 0),
    abandoned: yield* addJob(specs[0], "abandoned", 5),
  }

  const inputs = fakeJobFile.items.map((i) => digestOf(i.input))
  /** As it was signed: without a token limit. */
  const addTicket = Effect.fnUntraced(function* (
    jobId: string,
    spec: (typeof specs)[number],
    worker: (typeof workers)[number],
    state: "live" | "accepted",
  ) {
    const ticket = signObject(coordinator, {
      kind: "ticket",
      node: keyId,
      ticketId: randomUUID(),
      jobId,
      workload: "eval",
      modelSpecDigest: digestOf(spec),
      runtimeBuild: build,
      inputs,
      samples: 2,
      seeds: inputs.map(() => [1, 2]),
      release: fakeJobFile.release,
      workerId: worker.id,
      machineKeyId: worker.pair.keyId,
      operatorId,
      requiresAttestation: "none",
      requester: "owner",
      nonce: "A".repeat(43),
      issuedAt: at,
      acceptBy: at,
      expiresAt: at,
      coordinatorKeyId: keyId,
    })
    const digest = digestOf(ticket)
    yield* sql`INSERT INTO tickets ${sql.insert({
      id: ticket.ticketId,
      jobId,
      workerId: worker.id,
      attempt: 1,
      digest,
      ticket: json(ticket),
      issuedAt: at,
      leaseExpiresAt: at,
      acceptedAt: at,
      state,
      endedAt: state === "live" ? null : at,
    })}`
    return { ticket, digest }
  })
  const done = yield* addTicket(jobs.accepted, specs[0], workers[0], "accepted")
  const live = yield* addTicket(jobs.leased, specs[1], workers[1], "live")

  const resultDigest = hex()
  const logIndex = yield* sql<{ next: number }>`SELECT count(*)::integer AS next FROM log_entries`
  const receipt = signObject(coordinator, {
    kind: "receipt",
    resultDigest,
    ticketDigest: done.digest,
    verdict: "accepted",
    checks: ["envelope", "ticket", "body", "runtime", "executions", "privacy", "timing", "replay"],
    failedCheck: null,
    reason: null,
    requester: "owner",
    receivedAt: at,
    logIndex: logIndex[0]?.next ?? 0,
    coordinatorKeyId: keyId,
  })
  yield* log({
    type: "receipt",
    payload: {
      receiptDigest: digestOf(receipt),
      resultDigest,
      ticketDigest: done.digest,
      workerId: workers[0].id,
      verdict: "accepted",
    },
  })
  const ticketId = done.ticket.ticketId
  yield* sql`INSERT INTO receipts ${sql.insert({ ticketId, receipt: json(receipt) })}`
  for (const [i, inputDigest] of inputs.entries())
    for (const sample of [0, 1]) {
      const digest = hex()
      yield* sql`INSERT INTO executions ${sql.insert({ digest, ticketId, inputDigest, sample })}`
      yield* sql`INSERT INTO grades ${sql.insert({
        executionDigest: digest,
        scorerDigest: hex(),
        score: 1 - i,
        detail: null,
        gradedAt: at,
      })}`
    }
  const counts = {
    inputTokens: 1,
    cachedInputTokens: 0,
    outputTokens: 2,
    reasoningTokens: null,
    computeSeconds: 3,
  }
  const usage = {
    recordId: randomUUID(),
    corrects: null,
    recordedAt: at,
    node: keyId,
    requesterAccount: "owner",
    requesterReference: "old-accepted",
    operatorId,
    workerId: workers[0].id,
    supplierAccount: "alice",
    jobId: jobs.accepted,
    ticketId,
    attempt: 1,
    workload: "eval",
    purpose: "requested",
    modelSpecDigest: digestOf(specs[0]),
    runtimeBuild: build,
    hardwareClass: "test-cpu",
    attestationTier: "none",
    tokenLimit: 64,
    deadline: null,
    serviceClass: "interruptible",
    quantities: [
      {
        purpose: "requested",
        executionsRequested: 4,
        executionsCompleted: 4,
        executionsTruncated: 0,
        workerCounts: counts,
        nodeCounts: counts,
      },
    ],
    queuedAt: at,
    leasedAt: at,
    startedAt: at,
    finishedAt: at,
    acceptedAt: at,
    outcome: "accepted",
    reason: null,
  }
  yield* sql`INSERT INTO usage_records ${sql.insert({ record: json(usage) })}`
  return { build, unnamedBuild, disputedBuild, specs, workers, jobs, live, done, receipt }
})
