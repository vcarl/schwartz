/** The CLI contract and the worker API, against real processes and the raw bytes they send. */
import { type ChildProcess, execFile, spawn } from "node:child_process"
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { promisify } from "node:util"
import {
  digestOf,
  encodeResult,
  LIMITS,
  type LogEntry,
  type Receipt,
  signObject,
  type UsageRecord,
  verifyLogChain,
  verifyObject,
} from "@schwartz/contracts"
import { FAKE_RUNTIME, fakeJobFile } from "@schwartz/contracts/fixtures"
import { layerDatabase } from "@schwartz/db-schema"
import { makeTestDatabase } from "@schwartz/db-schema/testing"
import { ConfigProvider, Effect, Exit, Layer, Scope } from "effect"
import { SqlClient } from "effect/sql"
import { afterAll, beforeAll, expect, it } from "vitest"
import {
  jobFor,
  newModel,
  newWorker,
  type PollResponse,
  run,
  s3,
  type TestWorker,
} from "./support.ts"

const main = join(import.meta.dirname, "../src/main.ts")
const directory = mkdtempSync(join(tmpdir(), "coordinator-cli-"))
const keyFile = join(directory, "coordinator.pem")
const scope = Effect.runSync(Scope.make())
let env: Record<string, string | undefined> = {}
let server: ChildProcess | undefined
let base = ""
let node = ""
let publicKey = ""

const cli = async <A>(...args: ReadonlyArray<string>): Promise<A> => {
  const { stdout } = await promisify(execFile)(process.execPath, [main, ...args], { env })
  return JSON.parse(stdout)
}
const file = (value: unknown) => {
  const path = join(directory, `${digestOf(value)}.json`)
  writeFileSync(path, JSON.stringify(value))
  return path
}
const iso = (offset = 0) => new Date(Date.now() + offset).toISOString()

/** Every response body the server sent to a worker. */
const sent: Array<string> = []
const post = async (path: string, body: unknown) => {
  const response = await fetch(`${base}/v1/worker/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  sent.push(text)
  return { status: response.status, body: text === "" ? null : JSON.parse(text) }
}
const send = (worker: TestWorker, kind: string, fields: object, over: object = {}) =>
  post(
    kind,
    signObject(worker.pair, {
      kind,
      node,
      machineKeyId: worker.pair.keyId,
      signedAt: iso(),
      ...fields,
      ...over,
    }),
  )
const poll = (worker: TestWorker, over: object = {}) =>
  send(worker, "poll", { advertisement: worker.advertisement(iso()) }, over)

beforeAll(async () => {
  const url = await Effect.runPromise(Scope.provide(makeTestDatabase, scope))
  env = { ...process.env, ...s3, DATABASE_URL: url, COORDINATOR_KEY_FILE: keyFile, PORT: "0" }
  const key = await cli<{ publicKey: string; keyId: string }>("keygen")
  node = key.keyId
  publicKey = key.publicKey
  await expect(cli("serve")).rejects.toThrow()
  await cli("migrate")
  await cli("migrate")
  server = spawn(process.execPath, [main, "serve"], { env, stdio: ["ignore", "pipe", "inherit"] })
  if (server.stdout === null) throw new Error("no stdout")
  for await (const line of createInterface({ input: server.stdout })) {
    base = JSON.parse(line).listening
    break
  }
})
afterAll(async () => {
  server?.kill("SIGTERM")
  await Effect.runPromise(Scope.close(scope, Exit.void))
})

it("keygen writes a private file once", async () => {
  expect(statSync(keyFile).mode & 0o777).toBe(0o600)
  const before = readFileSync(keyFile, "utf8")
  await expect(cli("keygen")).rejects.toMatchObject({ stdout: "" })
  expect(readFileSync(keyFile, "utf8")).toBe(before)
})

it("runs a job from `job add` to a receipt, and tells the worker nothing it must not know", async () => {
  const model = newModel()
  const worker = newWorker(node, model)
  const request = worker.enrollmentRequest(iso())
  const forged = file({ ...request, platform: "macos" })
  await expect(cli("enroll", forged, "--operator", "alice")).rejects.toThrow()
  expect((await poll(worker)).body).toMatchObject({ reason: "unknown-key" })

  const record = await cli<{ signature: string }>("enroll", file(request), "--operator", "alice")
  expect(record).toMatchObject({ workerId: worker.workerId, operatorHandle: "alice" })
  expect(verifyObject(publicKey, record)).toBe(true)
  await expect(cli("enroll", file(request), "--operator", "alice")).rejects.toThrow()
  expect(await cli("model", "add", file(model))).toEqual({ modelSpecDigest: digestOf(model) })
  await cli("runtime", "add", FAKE_RUNTIME.artifactDigest)

  // What only the owner may know, in words that appear nowhere else.
  const reference = "canary-of-the-owner"
  const job = jobFor(model, {
    purpose: "canary",
    requesterReference: reference,
    items: fakeJobFile.items.map((item, i) => ({
      ...item,
      key: `pool/hidden-key-${i}`,
      scorer: { kind: "exact-match", expected: `hidden-answer-${i}` },
    })),
  })
  const { jobId } = await cli<{ jobId: string }>("job", "add", file(job))
  expect(await cli("job", "add", file(job))).toEqual({ jobId })

  const { assignment }: PollResponse = (await poll(worker)).body
  if (assignment === null) throw new Error("expected a ticket")
  const { ticket } = assignment
  const ticketDigest = digestOf(ticket)
  expect(ticket.jobId).toBe(jobId)
  expect(verifyObject(publicKey, ticket)).toBe(true)
  expect(assignment.modelSpec).toEqual(model)
  for (const { digest, url } of assignment.inputs)
    expect(digestOf(await (await fetch(url)).json())).toBe(digest)
  expect((await poll(worker)).body.assignment.ticket).toEqual(ticket)

  const beat = await send(worker, "heartbeat", { ticketDigest, progress: 0 })
  expect(Date.parse(beat.body.leaseExpiresAt)).toBeGreaterThan(Date.now())
  const body = run(ticket, model, iso())
  const { bytes, digest: resultDigest } = encodeResult(body)
  const upload = await send(worker, "upload", { ticketDigest, resultDigest, size: bytes.length })
  const put = await fetch(upload.body.url, { method: "PUT", body: Buffer.from(bytes) })
  expect(put.status).toBe(200)
  const envelope = worker.envelope(ticket, body)
  const finalized = await send(worker, "finalize", { envelope })
  expect(finalized).toMatchObject({ status: 200, body: { verdict: "accepted" } })
  expect(verifyObject(publicKey, finalized.body)).toBe(true)
  expect(await send(worker, "finalize", { envelope })).toMatchObject({
    status: 409,
    body: { _tag: "TicketNotLive", reason: "ended" },
  })

  const shown = await cli<{ state: string; attempts: number; receipts: Array<Receipt> }>(
    "job",
    "show",
    jobId,
  )
  expect(shown).toEqual({
    jobId,
    state: "accepted",
    attempts: 1,
    receipts: [finalized.body],
    grades: [],
  })
  const usage = await cli<Array<UsageRecord>>("usage", jobId)
  expect(usage).toMatchObject([
    { outcome: "accepted", purpose: "canary", requesterReference: reference },
  ])

  // Refusals quote nothing either (SPEC §3.5, §6.7).
  const everything = sent.join("\n")
  for (const secret of [
    "purpose",
    "canary",
    "scorer",
    "expected",
    "exact-match",
    "hidden",
    "alice",
  ])
    expect(everything).not.toContain(secret)
})

it("refuses every request that is not signed by a key in good standing (SPEC §6.8)", async () => {
  const model = newModel()
  const worker = newWorker(node, model)
  await cli("enroll", file(worker.enrollmentRequest(iso())), "--operator", "bob")
  const refused = (reason: string) => ({ status: 403, body: { _tag: "RequestRefused", reason } })

  expect(await poll(worker, { node: "ab".repeat(32) })).toMatchObject(refused("wrong-node"))
  expect(await poll(worker, { signedAt: iso(-61_000) })).toMatchObject(refused("clock-skew"))
  expect(await poll(worker, { signedAt: iso(61_000) })).toMatchObject(refused("clock-skew"))
  const stranger = newWorker(node, model)
  const posing = { ...worker, pair: { ...stranger.pair, keyId: worker.pair.keyId } }
  expect(await poll(posing)).toMatchObject(refused("bad-signature"))
  const borrowed = { advertisement: stranger.advertisement(iso()) }
  expect(await poll(worker, borrowed)).toMatchObject(refused("bad-signature"))
  expect((await poll(worker, { extra: 1 })).status).toBe(400)
  expect((await post("poll", " ".repeat(LIMITS.bodyBytes))).status).toBe(413)
  expect(await poll(worker)).toMatchObject({ status: 200, body: { assignment: null } })

  await cli("revoke", worker.workerId)
  await expect(cli("revoke", worker.workerId)).rejects.toThrow()
  expect(await poll(worker)).toMatchObject(refused("revoked-key"))
})

it("the log is one chain of public facts, and SIGTERM stops the server cleanly", async () => {
  const rows = await Effect.runPromise(
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ entry: LogEntry }>`SELECT entry FROM log_entries ORDER BY index`,
    ).pipe(
      Effect.provide(
        layerDatabase.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))),
      ),
    ),
  )
  const log = rows.map((r) => r.entry)
  expect(verifyLogChain(log)).toBe(true)
  expect(log.map((e) => e.type)).toEqual([
    "coordinator-key",
    "worker-enrolled",
    "model-spec-added",
    "runtime-build-added",
    "receipt",
    "worker-enrolled",
    "key-revoked",
  ])
  expect(JSON.stringify(log)).not.toContain("canary")
  const stopped = new Promise((resolve) => server?.once("exit", resolve))
  server?.kill("SIGTERM")
  expect(await stopped).toBe(130)
})
