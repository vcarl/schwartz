/** The CLI contract and the worker API, against real processes and the raw bytes they send. */
import type { ChildProcess } from "node:child_process"
import { mkdtempSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  digestOf,
  encodeResult,
  LIMITS,
  type LogEntry,
  type Receipt,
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
  client,
  execCli,
  iso,
  jobFor,
  newModel,
  newWorker,
  type PollResponse,
  run,
  runCli,
  s3,
  serve,
  writeJson,
} from "./support.ts"

const directory = mkdtempSync(join(tmpdir(), "coordinator-cli-"))
const keyFile = join(directory, "coordinator.pem")
const scope = Effect.runSync(Scope.make())
let env: Record<string, string | undefined> = {}
let server: ChildProcess | undefined
let base = ""
let node = ""
let publicKey = ""

const cli = <A>(...args: ReadonlyArray<string>) => runCli<A>(env, ...args)
const file = (value: unknown) => writeJson(directory, value)

/** Every response body the server sent to a worker. */
const sent: Array<string> = []
const { post, send, poll } = client(() => ({ base, node }), sent)

beforeAll(async () => {
  const url = await Effect.runPromise(Scope.provide(makeTestDatabase, scope))
  env = { ...process.env, ...s3, DATABASE_URL: url, COORDINATOR_KEY_FILE: keyFile, PORT: "0" }
  const key = await cli<{ publicKey: string; keyId: string }>("keygen")
  node = key.keyId
  publicKey = key.publicKey
  await expect(cli("serve")).rejects.toThrow()
  await cli("migrate")
  await cli("migrate")
  ;({ server, base } = await serve(env))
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

it("lists the models a worker could serve on its builds, and their total size", async () => {
  const [unknown, sourced] = [newModel(), newModel()]
  const weightsSources = sourced.weightsDigests.map((digest) => ({
    digest,
    size: 1_234,
    url: "https://example.org/model.gguf",
  }))
  const downloadable = { ...sourced, weightsSources }
  const elsewhere = { ...newModel(), runtimeBuilds: [digestOf("a build that is not listed")] }
  for (const model of [unknown, downloadable, elsewhere]) await cli("model", "add", file(model))
  await cli("runtime", "add", FAKE_RUNTIME.artifactDigest)
  const worker = newWorker(node, unknown)
  const ask = async (...runtimeBuilds: Array<string>) =>
    (await send(worker, "models", { runtimeBuilds })).body
  expect(await ask(FAKE_RUNTIME.artifactDigest)).toMatchObject({ reason: "unknown-key" })
  await cli("enroll", file(worker.enrollmentRequest(iso())), "--operator", "models")

  const { models } = await ask(FAKE_RUNTIME.artifactDigest)
  expect(models.slice(0, 2)).toEqual([
    { modelSpec: downloadable, totalBytes: 1_234 },
    { modelSpec: unknown, totalBytes: null },
  ])
  // On the worker's word alone, a build that is not on the manifest serves nothing.
  expect(await ask(...elsewhere.runtimeBuilds)).toEqual({ models: [] })
  expect(await ask()).toEqual({ models: [] })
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
  const tooLarge = { ticketDigest, resultDigest, size: LIMITS.resultBytes }
  expect((await send(worker, "upload", tooLarge)).body).toMatchObject({ reason: "too-large" })
  const upload = await send(worker, "upload", { ticketDigest, resultDigest, size: bytes.length })
  const put = await fetch(upload.body.url, { method: "PUT", body: Buffer.from(bytes) })
  expect(put.status).toBe(200)
  const envelope = worker.envelope(ticket, body)
  const finalized = await send(worker, "finalize", { envelope })
  expect(finalized).toMatchObject({ status: 200, body: { verdict: "accepted" } })
  expect(verifyObject(publicKey, finalized.body)).toBe(true)
  expect((await send(worker, "finalize", { envelope })).body).toEqual(finalized.body)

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

it("`job add` warns when full-length answers would not fit in a result, and queues the job", async () => {
  const add = async (samples: number, maxTokens: number) => {
    const model = { ...newModel(), maxTokens }
    await cli("model", "add", file(model))
    const { stdout, stderr } = await execCli(env, "job", "add", file(jobFor(model, { samples })))
    expect(JSON.parse(stdout)).toEqual({ jobId: expect.any(String) })
    return stderr
  }
  // Two items: 2 x 6 x 65,536 x 160 bytes is 120 MiB; with 7 samples it is 140.
  expect(await add(6, 65_536)).toBe("")
  expect(await add(7, 65_536)).toContain("about 140 MiB, and the limit is 128 MiB")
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
    "model-spec-added",
    "model-spec-added",
    "worker-enrolled",
    "key-revoked",
  ])
  expect(JSON.stringify(log)).not.toContain("canary")
  const stopped = new Promise((resolve) => server?.once("exit", resolve))
  server?.kill("SIGTERM")
  expect(await stopped).toBe(130)
})
