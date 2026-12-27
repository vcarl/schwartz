/** A real server under attack, restarted, and cut off from Postgres. */
import type { ChildProcess } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { connect, createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { digestOf, encodeResult, LIMITS, type ModelSpec, type Ticket } from "@schwartz/contracts"
import { FAKE_RUNTIME } from "@schwartz/contracts/fixtures"
import { makeTestDatabase } from "@schwartz/db-schema/testing"
import { Effect, Exit, Scope } from "effect"
import { afterAll, beforeAll, expect, it } from "vitest"
import {
  client,
  type Env,
  iso,
  jobFor,
  newModel,
  newWorker,
  run,
  runCli,
  s3,
  serve,
  type TestWorker,
  writeJson,
} from "./support.ts"

const LEASE_SECONDS = 5
const directory = mkdtempSync(join(tmpdir(), "coordinator-server-"))
const file = (value: unknown) => writeJson(directory, value)
const scope = Effect.runSync(Scope.make())
const wait = (seconds: number) => new Promise((r) => setTimeout(r, seconds * 1_000))
let env: Env = {}
let server: ChildProcess | undefined
let base = ""
let node = ""
const { send, poll } = client(() => ({ base, node }))
const cli = <A>(...args: ReadonlyArray<string>) => runCli<A>(env, ...args)

/** Stands between the server and Postgres, so that a test can cut the line. */
const sockets = new Set<Socket>()
let online = true
const proxy = createServer((near) => {
  if (!online) {
    near.destroy()
    return
  }
  const far = connect(Number(process.env["SCHWARTZ_PG_PORT"] ?? "55432"), "127.0.0.1")
  for (const [a, b] of [
    [near, far],
    [far, near],
  ] as const) {
    sockets.add(a)
    a.on("error", () => {}).on("close", () => {
      sockets.delete(a)
      b.destroy()
    })
    a.pipe(b)
  }
})

beforeAll(async () => {
  const url = await Effect.runPromise(Scope.provide(makeTestDatabase, scope))
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r))
  const address = proxy.address()
  if (address === null || typeof address === "string") throw new Error("no port")
  env = {
    ...process.env,
    ...s3,
    DATABASE_URL: url.replace(/:\d+\//, `:${address.port}/`),
    COORDINATOR_KEY_FILE: join(directory, "coordinator.pem"),
    ACCEPT_SECONDS: String(LEASE_SECONDS),
    LEASE_SECONDS: String(LEASE_SECONDS),
  }
  node = (await cli<{ keyId: string }>("keygen")).keyId
  await cli("migrate")
  await cli("runtime", "add", FAKE_RUNTIME.artifactDigest)
  ;({ server, base } = await serve(env))
})
afterAll(async () => {
  server?.kill("SIGTERM")
  await Effect.runPromise(Scope.close(scope, Exit.void))
  proxy.close()
})

const leased = async (model: ModelSpec = newModel()) => {
  const worker = newWorker(node, model)
  await cli("model", "add", file(model))
  await cli("enroll", file(worker.enrollmentRequest(iso())), "--operator", "alice")
  const { jobId } = await cli<{ jobId: string }>("job", "add", file(jobFor(model)))
  const ticket: Ticket = (await poll(worker)).body.assignment.ticket
  const beat = () => send(worker, "heartbeat", { ticketDigest: digestOf(ticket), progress: 0 })
  return { model, worker, ticket, jobId, beat }
}
const upload = async (worker: TestWorker, ticket: Ticket, resultDigest: string, body: Buffer) => {
  const fields = { ticketDigest: digestOf(ticket), resultDigest, size: body.length }
  const { url } = (await send(worker, "upload", fields)).body
  expect((await fetch(url, { method: "PUT", body })).status).toBe(200)
}
const submit = async ({ worker, ticket, model }: Awaited<ReturnType<typeof leased>>) => {
  const body = run(ticket, model, iso())
  const { bytes, digest } = encodeResult(body)
  await upload(worker, ticket, digest, Buffer.from(bytes))
  return send(worker, "finalize", { envelope: worker.envelope(ticket, body) })
}

const big = () => ({ ...newModel(), maxTokens: LIMITS.tokens, contextSize: LIMITS.tokens })
/** As many values as a big model's ticket allows, in a body that passes every check. */
const slowest = ({ worker, ticket, model }: Awaited<ReturnType<typeof leased>>) => {
  const legal = run(ticket, model, iso())
  const n = LIMITS.tokens
  const alternatives = Array(5).fill([0, 0])
  const full = {
    ...legal,
    executions: legal.executions.map((e) => ({
      ...e,
      tokens: {
        ids: Array(n).fill(0),
        logprobs: Array(n).fill(0),
        top: Array(n).fill(alternatives),
      },
    })),
  }
  return { ...encodeResult(full), envelope: worker.envelope(ticket, full) }
}

it("stays up and answers others while hostile bodies are finalized (SPEC §5.2)", async () => {
  const [other, junk, dense] = [await leased(), await leased(big()), await leased(big())]

  // Tiny values up to the size limit: gigabytes, if they were ever parsed.
  const honest = run(junk.ticket, junk.model, iso())
  const [header] = Buffer.from(encodeResult(honest).bytes).toString().split("\n")
  const start = `${header}\n{"tokens":[`
  const pairs = Math.floor((LIMITS.resultBytes - start.length - 5) / 3)
  const hostile = Buffer.from(`${start}${"[],".repeat(pairs)}[]]}\n`)
  const junkEnvelope = junk.worker.envelope(junk.ticket, honest)

  const { bytes, digest, envelope: denseEnvelope } = slowest(dense)

  // Everyone's lease is short here, and preparing this took a while.
  const beating = setInterval(() => {
    void junk.beat()
    void dense.beat()
  }, 1_000)
  try {
    await Promise.all([
      upload(junk.worker, junk.ticket, junkEnvelope.resultDigest, hostile),
      upload(dense.worker, dense.ticket, digest, Buffer.from(bytes)),
    ])
    let running = true
    const attacks = Promise.all(
      Array.from({ length: 12 }, () => [
        send(junk.worker, "finalize", { envelope: junkEnvelope }),
        send(dense.worker, "finalize", { envelope: denseEnvelope }),
      ]).flat(),
    ).finally(() => {
      running = false
    })
    let longest = 0
    while (running) {
      const asked = performance.now()
      expect((await other.beat()).status).toBe(200)
      longest = Math.max(longest, performance.now() - asked)
      await wait(0.05)
    }
    expect(longest).toBeLessThan(2_000)
    const answers = await attacks
    for (const [i, { status, body }] of answers.entries())
      expect({ status, verdict: body?.verdict }).toEqual({
        status: 200,
        verdict: i % 2 === 0 ? "rejected" : "accepted",
      })
    expect(answers[0]?.body).toMatchObject({ reason: "execution 0: too many values" })
  } finally {
    clearInterval(beating)
  }
  expect(server?.exitCode).toBeNull()
})

it("a worker that hangs up on finalize still ends its ticket, after one body", async () => {
  const attacker = await leased(big())
  const honest = await leased()
  const body = slowest(attacker)
  const keep = setInterval(() => void honest.beat(), 1_000)
  try {
    await attacker.beat()
    await upload(attacker.worker, attacker.ticket, body.digest, Buffer.from(body.bytes))
    const finalize = (signal?: AbortSignal) =>
      send(attacker.worker, "finalize", { envelope: body.envelope }, {}, signal)

    const began = performance.now()
    const hangUp = () =>
      finalize(AbortSignal.timeout(100)).then(
        () => "answered",
        () => "hung up",
      )
    expect(await hangUp()).toBe("hung up")
    const waited = submit(honest).then((answer) => ({ answer, ms: performance.now() - began }))
    // Heartbeats keep the lease, and say when the ticket has ended.
    while ((await attacker.beat()).status === 200) await Promise.all([hangUp(), hangUp()])
    const oneBody = performance.now() - began

    const { answer, ms } = await waited
    expect(answer.body).toMatchObject({ verdict: "accepted" })
    expect(ms).toBeLessThan(oneBody + 1_000)
    expect((await finalize()).body).toMatchObject({ verdict: "accepted" })
    expect(await cli("usage", attacker.jobId)).toMatchObject([{ outcome: "accepted" }])
  } finally {
    clearInterval(keep)
  }
})

it("a restart longer than a lease costs no worker its ticket (SPEC §5.5)", async () => {
  const held = await leased()
  const stopped = new Promise((resolve) => server?.once("exit", resolve))
  server?.kill("SIGTERM")
  await stopped
  await wait(LEASE_SECONDS + 2)
  ;({ server, base } = await serve(env))
  await wait(2) // at least one sweep
  expect((await submit(held)).body).toMatchObject({ verdict: "accepted" })
  expect(await cli("usage", held.jobId)).toMatchObject([{ outcome: "accepted" }])
})

it("neither does a Postgres outage longer than a lease (SPEC §5.5)", async () => {
  const held = await leased()
  online = false
  for (const socket of sockets) socket.destroy()
  await wait(LEASE_SECONDS + 2)
  expect((await held.beat()).status).toBe(500)
  online = true
  await expect.poll(async () => (await held.beat()).status, { timeout: 10_000 }).toBe(200)
  expect((await submit(held)).body).toMatchObject({ verdict: "accepted" })
})
