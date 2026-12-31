/** The CLI contract and the worker API, against real processes and the raw bytes they send. */
import { type ChildProcess, spawn } from "node:child_process"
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

it("says in --help what every command does", async () => {
  for (const group of [[], ["account"], ["runtime"], ["model"], ["job"], ["repository"]]) {
    // A runner may ask for colors, which would stand between the words.
    const { stdout } = await execCli(
      { ...env, FORCE_COLOR: undefined, NO_COLOR: "1" },
      ...group,
      "--help",
    )
    const commands = (stdout.split("SUBCOMMANDS\n")[1] ?? "").trimEnd().split("\n")
    for (const line of commands) expect(line).toMatch(/^ +[\w-]+ {2,}\w+ \w+/)
  }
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
  await cli("runtime", "add", "fake", FAKE_RUNTIME.artifactDigest)

  // What only the owner may know, in words that appear nowhere else.
  const reference = "canary-of-the-owner"
  const job = jobFor(model, {
    purpose: "canary",
    requesterReference: reference,
    items: fakeJobFile.items.map((item, i) => ({
      ...item,
      key: `pool/hidden-key-${i}`,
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
  // On the wire, what the worker drops its work for (SPEC §4.6).
  for (const [kind, fields] of [
    ["heartbeat", { ticketDigest, progress: 0 }],
    ["upload", { ticketDigest, resultDigest, size: bytes.length }],
  ] as const)
    expect(await send(worker, kind, fields), kind).toMatchObject({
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
    reason: null,
    receipts: [finalized.body],
  })
  const usage = await cli<Array<UsageRecord>>("usage", jobId)
  expect(usage).toMatchObject([
    { outcome: "accepted", purpose: "canary", requesterReference: reference },
  ])

  // Refusals quote nothing either (SPEC §6.7).
  const everything = sent.join("\n")
  for (const secret of ["purpose", "canary", "hidden", "alice"])
    expect(everything).not.toContain(secret)
})

it("refuses a job file from before the node stopped grading, and repeats no answer (SPEC §3.5)", async () => {
  const model = newModel()
  await cli("model", "add", file(model))
  const job = jobFor(model)
  const scorer = { kind: "exact-match", expected: "the-right-answer" }
  const old = file({ ...job, items: job.items.map((item) => ({ ...item, scorer })) })
  const { stdout, stderr } = await execCli(env, "job", "add", old).catch((e) => e)
  expect(stdout).toBe("")
  expect(stderr).toBe(
    "this node does not grade: take `scorer` out of every item, and keep the answers yourself\n",
  )
  expect(stderr).not.toContain("the-right-answer")
  // Any other key that a job file does not have is refused as well.
  const typo = file({ ...job, items: job.items.map((item) => ({ ...item, answer: "x" })) })
  await expect(cli("job", "add", typo)).rejects.toThrow(/\["answer"\]/)
})

it("`job add` warns when full-length answers would not fit in a result, and queues the job", async () => {
  const add = async (samples: number, maxTokens: number) => {
    const model = { ...newModel(), contextSize: 2 * maxTokens }
    await cli("model", "add", file(model))
    const job = file(jobFor(model, { samples, maxTokens }))
    const { stdout, stderr } = await execCli(env, "job", "add", job)
    expect(JSON.parse(stdout)).toEqual({ jobId: expect.any(String) })
    return stderr
  }
  // Two items: 2 x 6 x 65,536 x 160 bytes is 120 MiB; with 7 samples it is 140.
  const fits = await add(6, 65_536)
  expect(fits).not.toContain("MiB")
  // The other warning: why it cannot start (SPEC §8.2).
  expect(fits).toContain("cannot start yet: no worker holds this model")
  expect(await add(7, 65_536)).toContain("about 140 MiB, and the limit is 128 MiB")
})

it("takes a new address for a model without making a new model (SPEC §5.4)", async () => {
  const model = newModel()
  const worker = newWorker(node, model)
  await cli("enroll", file(worker.enrollmentRequest(iso())), "--operator", "carol")
  const from = (host: string) => [
    { digest: model.weightsDigests[0], size: 1_234, url: `https://${host}/model.gguf` },
  ]
  const offered = async () => {
    const asked = await send(worker, "models", { runtimeBuilds: [FAKE_RUNTIME.artifactDigest] })
    return asked.body.models.filter((m: { modelSpec: object }) => digestOf(m.modelSpec) === digest)
  }
  const digest = digestOf(model)
  for (const host of ["a.example", "b.example"]) {
    const sources = file(from(host))
    expect(await cli("model", "add", file(model), "--sources", sources)).toEqual({
      modelSpecDigest: digest,
    })
    expect(await offered()).toEqual([{ modelSpec: model, weightsSources: from(host) }])
  }
  await cli("model", "add", file(model))
  expect(await offered()).toEqual([{ modelSpec: model, weightsSources: from("b.example") }])
  const others = file([{ ...from("a.example")[0], digest: "ab".repeat(32) }])
  await expect(cli("model", "add", file(model), "--sources", others)).rejects.toThrow()
})

it("tells a worker from before the contracts changed to update, whatever it asks (SPEC §6.8)", async () => {
  for (const kind of ["poll", "heartbeat", "enroll", "models"]) {
    const response = await fetch(`${base}/v1/worker/${kind}`, { method: "POST", body: "{}" })
    expect(response.status).toBe(403)
    // Its `RequestRefused`, with a reason that it knows and answers with "Update the worker".
    expect(await response.json()).toEqual({ _tag: "RequestRefused", reason: "bad-signature" })
  }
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

it("looks for old uploads when it starts (SPEC §5.5)", async () => {
  // Nothing here is 7 days old, so the only sign of it is that it cannot read a store that is not there.
  const child = spawn(process.execPath, [join(import.meta.dirname, "../src/main.ts"), "serve"], {
    env: { ...env, S3_BUCKET: "no-such-bucket" },
    stdio: ["ignore", "ignore", "pipe"],
  })
  // Ends the wait, and the process, if it never says so.
  const deadline = setTimeout(() => child.kill("SIGTERM"), 30_000)
  let said = ""
  for await (const text of child.stderr.setEncoding("utf8")) {
    said += text
    if (said.includes("deleting old uploads failed")) break
  }
  clearTimeout(deadline)
  child.kill("SIGTERM")
  expect(said).toContain("deleting old uploads failed")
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
    "model-spec-added",
    "worker-enrolled",
    "model-spec-added",
    "worker-enrolled",
    "key-revoked",
  ])
  // Without the pairing words: they are random, and "canary" is one they can draw.
  expect(
    JSON.stringify(log, (key, value) => (key === "fingerprintWords" ? undefined : value)),
  ).not.toContain("canary")
  const stopped = new Promise((resolve) => server?.once("exit", resolve))
  server?.kill("SIGTERM")
  expect(await stopped).toBe(130)
})

it("registers every build that install.sh can install", async () => {
  const table = readFileSync(new URL("../../../apps/worker/image/runtimes.txt", import.meta.url))
  const variants = new Set(
    [...table.toString().matchAll(/^(?!base|build)(\S+) \S+\.tar\.gz /gm)].map((m) => m[1]),
  )
  const added = await cli<Array<{ variant: string }>>("runtime", "add-supported")
  expect(added.map((b) => b.variant).sort()).toEqual([...variants].sort())
  expect(variants.size).toBeGreaterThan(0)
})
