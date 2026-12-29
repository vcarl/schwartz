import { randomUUID } from "node:crypto"
import { PgClient } from "@effect/sql-pg"
import { assert, expect, layer } from "@effect/vitest"
import {
  digestOf,
  generateKeyPair,
  hardwareIdOf,
  type LogEntry,
  type LogEvent,
  nextLogEntry,
  signObject,
  type Ticket,
  type UsageRecord,
  verifyObject,
  workerIdOf,
} from "@schwartz/contracts"
import { fakeJobFile, fakeModelSpec } from "@schwartz/contracts/fixtures"
import { Effect, Schema } from "effect"
import {
  EnrollmentRow,
  JobRow,
  LogEntryRow,
  migrate,
  PasskeyRow,
  TicketRow,
  UsageRecordRow,
} from "../src/index.ts"
import { layerTestDatabase } from "../src/testing.ts"

const at = "2027-01-02T03:04:05.678Z"
const coordinator = generateKeyPair()
const hex = () => digestOf(randomUUID())

/** Runs a statement that must fail, and returns the server's message. */
const refused = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flip(effect).pipe(
    Effect.map((e) => {
      let text = ""
      for (let c: unknown = e; c instanceof Error; c = c.cause) text += `${c.message}\n`
      return text
    }),
  )

const addWorker = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  const operatorId = randomUUID()
  const machineKeyId = hex()
  const id = workerIdOf(machineKeyId)
  yield* sql`INSERT INTO operators ${sql.insert({ id: operatorId, handle: `op-${id}`, admittedAt: at })}`
  yield* sql`INSERT INTO workers ${sql.insert({
    id,
    operatorId,
    machineKeyId,
    supplierAccount: `op-${id}`,
    enrollment: sql.json({}),
  })}`
  return { id, operatorId, machineKeyId }
})

const addJob = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  const modelSpecDigest = digestOf(fakeModelSpec)
  yield* sql`INSERT INTO model_specs ${sql.insert({
    digest: modelSpecDigest,
    spec: sql.json(fakeModelSpec),
    addedAt: at,
  })} ON CONFLICT DO NOTHING`
  const id = randomUUID()
  yield* sql`INSERT INTO jobs ${sql.insert({
    id,
    requester: "owner",
    requesterReference: id,
    workload: "eval",
    purpose: "requested",
    modelSpecDigest,
    release: sql.json(fakeJobFile.release),
    requiresAttestation: "none",
    samples: 2,
    tokenLimit: fakeJobFile.maxTokens,
    deadline: null,
    serviceClass: "interruptible",
    queuedAt: at,
  })}`
  return id
})

const addTicket = (
  jobId: string,
  worker: { readonly id: string; readonly operatorId: string; readonly machineKeyId: string },
  attempt: number,
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const inputs = fakeJobFile.items.map((i) => digestOf(i.input))
    const ticket: Ticket = signObject(coordinator, {
      kind: "ticket",
      node: coordinator.keyId,
      ticketId: randomUUID(),
      jobId,
      workload: "eval",
      modelSpecDigest: digestOf(fakeModelSpec),
      runtimeBuild: hex(),
      inputs,
      samples: 1,
      maxTokens: 64,
      seeds: inputs.map(() => [1]),
      release: fakeJobFile.release,
      workerId: worker.id,
      machineKeyId: worker.machineKeyId,
      operatorId: worker.operatorId,
      requiresAttestation: "none",
      requester: "owner",
      nonce: "A".repeat(43),
      issuedAt: at,
      acceptBy: at,
      expiresAt: at,
      coordinatorKeyId: coordinator.keyId,
    })
    yield* sql`INSERT INTO tickets ${sql.insert({
      id: ticket.ticketId,
      jobId,
      workerId: worker.id,
      attempt,
      digest: digestOf(ticket),
      ticket: sql.json(ticket),
      issuedAt: at,
      leaseExpiresAt: at,
    })}`
    return ticket
  })

const usage = (ticket: Ticket, corrects: string | null): UsageRecord => ({
  recordId: randomUUID(),
  corrects,
  recordedAt: at,
  node: ticket.node,
  requesterAccount: "owner",
  requesterReference: "r",
  operatorId: ticket.operatorId,
  workerId: ticket.workerId,
  supplierAccount: "s",
  jobId: ticket.jobId,
  ticketId: ticket.ticketId,
  attempt: 1,
  workload: "eval",
  purpose: "requested",
  modelSpecDigest: ticket.modelSpecDigest,
  runtimeBuild: ticket.runtimeBuild,
  hardwareClass: "h",
  attestationTier: "none",
  tokenLimit: 64,
  deadline: null,
  serviceClass: "firm",
  quantities: [],
  queuedAt: at,
  leasedAt: at,
  startedAt: null,
  finishedAt: null,
  acceptedAt: null,
  outcome: "expired",
  reason: null,
})

layer(layerTestDatabase)("the schema", (it) => {
  it.effect("applies each migration once", () =>
    Effect.gen(function* () {
      expect(yield* migrate).toEqual([])
    }),
  )

  it.effect("stores a ticket that still verifies and hashes the same", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const jobId = yield* addJob
      const ticket = yield* addTicket(jobId, yield* addWorker, 1)
      const [ticketRow] = yield* sql`SELECT * FROM tickets WHERE id = ${ticket.ticketId}`
      const row = yield* Schema.decodeUnknownEffect(TicketRow)(ticketRow)
      expect(digestOf(row.ticket)).toBe(row.digest)
      expect(verifyObject(coordinator.publicKey, row.ticket)).toBe(true)
      expect(row.issuedAt.toISOString()).toBe(at)
      const [jobRow] = yield* sql`SELECT * FROM jobs WHERE id = ${jobId}`
      const job = yield* Schema.decodeUnknownEffect(JobRow)(jobRow)
      expect(job).toMatchObject({ state: "queued", attempts: 0, release: fakeJobFile.release })
    }),
  )

  it.effect("allows one job per requester reference (SPEC §6.7)", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const [a, b] = [yield* addJob, yield* addJob]
      expect(
        yield* refused(sql`UPDATE jobs SET requester_reference = ${a} WHERE id = ${b}`),
      ).toContain("jobs_requester_requester_reference_key")
    }),
  )

  it.effect("allows one live ticket per job and per worker (SPEC §5.6)", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const [job, otherJob] = [yield* addJob, yield* addJob]
      const [worker, otherWorker] = [yield* addWorker, yield* addWorker]
      const ticket = yield* addTicket(job, worker, 1)
      expect(yield* refused(addTicket(job, otherWorker, 2))).toContain("tickets_one_live_per_job")
      expect(yield* refused(addTicket(otherJob, worker, 1))).toContain(
        "tickets_one_live_per_worker",
      )
      yield* sql`UPDATE tickets SET state = 'expired', ended_at = now() WHERE id = ${ticket.ticketId}`
      expect(yield* refused(addTicket(job, otherWorker, 1))).toContain("tickets_job_id_attempt_key")
      yield* addTicket(job, worker, 2)
    }),
  )

  it.effect("admits one request per enrollment token, for the token's operator (SPEC §4.3)", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const [{ operatorId }, other] = [yield* addWorker, yield* addWorker]
      const tokenSha = hex()
      yield* sql`INSERT INTO enrollment_tokens ${sql.insert({ tokenSha, operatorId, createdAt: at, expiresAt: at })}`
      const { publicKey, keyId } = generateKeyPair()
      const hardwareProfile = { chip: "c", cpuCores: 1, memoryBytes: 1, gpus: [], os: "o" }
      const machine = {
        machinePublicKey: publicKey,
        machineKeyId: keyId,
        platform: "linux",
        hardwareProfile,
        hardwareId: hardwareIdOf(hardwareProfile),
        hardwareClass: "h",
        workerBuild: hex(),
      }
      const insert = (over: object) =>
        sql`INSERT INTO enrollments ${sql.insert({
          id: randomUUID(),
          tokenSha,
          operatorId,
          machine: sql.json(machine),
          address: "127.0.0.1",
          requestedAt: at,
          expiresAt: at,
          ...over,
        })} RETURNING *`
      expect(yield* refused(insert({ operatorId: other.operatorId }))).toContain("foreign key")
      const [inserted] = yield* insert({})
      const row = yield* Schema.decodeUnknownEffect(EnrollmentRow)(inserted)
      expect(row).toMatchObject({ machineKeyId: keyId, machine, state: "pending" })
      expect(yield* refused(insert({}))).toContain("enrollments_token_sha_key")
      expect(yield* refused(sql`UPDATE enrollments SET state = 'confirmed'`)).toContain(
        "check constraint",
      )
    }),
  )

  it.effect("reads a passkey back, and keeps owner invites off the console (SPEC §4.2)", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const { operatorId } = yield* addWorker
      const passkey = {
        credentialId: "credential",
        operatorId,
        publicKey: new Uint8Array([1, 2, 255]),
        counter: 2n ** 32n - 1n,
        transports: ["internal", "hybrid"],
        createdAt: at,
      }
      const [inserted] = yield* sql`INSERT INTO passkeys ${sql.insert(passkey)} RETURNING *`
      const row = yield* Schema.decodeUnknownEffect(PasskeyRow)(inserted)
      expect({ ...row, publicKey: Uint8Array.from(row.publicKey) }).toEqual({
        ...passkey,
        createdAt: new Date(at),
      })
      const invite = (createdBy: string | null) =>
        sql`INSERT INTO invites ${sql.insert({
          tokenSha: hex(),
          role: "owner",
          createdBy,
          createdAt: at,
          expiresAt: at,
        })}`
      yield* invite(null)
      expect(yield* refused(invite(operatorId))).toContain("check constraint")
    }),
  )

  it.effect("keeps one original usage record per ticket, and corrections on it", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const insert = (record: UsageRecord) =>
        sql`INSERT INTO usage_records ${sql.insert({ record: sql.json(record) })} RETURNING *`
      const ticket = yield* addTicket(yield* addJob, yield* addWorker, 1)
      const other = yield* addTicket(yield* addJob, yield* addWorker, 1)
      const original = usage(ticket, null)
      const [inserted] = yield* insert(original)
      const row = yield* Schema.decodeUnknownEffect(UsageRecordRow)(inserted)
      expect(row).toEqual({
        recordId: original.recordId,
        corrects: null,
        ticketId: ticket.ticketId,
        jobId: ticket.jobId,
        record: original,
      })
      expect(yield* refused(insert(usage(ticket, null)))).toContain("usage_records_one_original")
      expect(yield* refused(insert(usage(other, original.recordId)))).toContain("foreign key")
      yield* insert(usage(ticket, original.recordId))
      expect(yield* refused(insert(usage(ticket, original.recordId)))).toContain(
        "usage_records_corrects_key",
      )
    }),
  )

  it.effect("keeps the log one unforked chain (SPEC §6.6)", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const insert = (entry: LogEntry) =>
        sql`INSERT INTO log_entries ${sql.insert({ entry: sql.json(entry) })} RETURNING *`
      const event = (): LogEvent => ({ type: "runtime-build-added", payload: { digest: hex() } })
      const first = nextLogEntry(null, event(), at)
      const [inserted] = yield* insert(first)
      expect((yield* Schema.decodeUnknownEffect(LogEntryRow)(inserted)).entry).toEqual(first)
      yield* insert(nextLogEntry(first, event(), at))
      expect(yield* refused(insert(nextLogEntry(first, event(), at)))).toContain("duplicate key")
      const second = nextLogEntry(null, event(), at)
      expect(yield* refused(insert({ ...second, index: 7 }))).toContain("check constraint")
    }),
  )

  it.effect("refuses to change or delete the log, receipts, executions, grades and usage", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const columns = {
        log_entries: "entry",
        receipts: "receipt",
        executions: "sample",
        grades: "score",
        usage_records: "record",
      }
      for (const [table, column] of Object.entries(columns))
        for (const statement of [
          `UPDATE ${table} SET ${column} = ${column}`,
          `DELETE FROM ${table}`,
          `TRUNCATE ${table} CASCADE`,
        ])
          assert.include(yield* refused(sql.unsafe(statement)), "is append-only", statement)
    }),
  )
})
