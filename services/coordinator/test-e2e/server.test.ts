/** A real server under attack, restarted, and cut off from Postgres. */
import type { ChildProcess } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { connect, createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  digestOf,
  type Execution,
  encodeResult,
  LIMITS,
  type ModelSpec,
  type Ticket,
} from "@schwartz/contracts"
import { FAKE_RUNTIME } from "@schwartz/contracts/fixtures"
import type { JobFile } from "@schwartz/contracts/job-file"
import { makeTestDatabase } from "@schwartz/db-schema/testing"
import { Effect, Exit, Scope } from "effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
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

/** Stands between a server and Postgres, so that a test can cut the line. */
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
  env = {
    ...process.env,
    ...s3,
    DATABASE_URL: url,
    COORDINATOR_KEY_FILE: join(directory, "coordinator.pem"),
  }
  node = (await cli<{ keyId: string }>("keygen")).keyId
  await cli("migrate")
  await cli("runtime", "add", "fake", FAKE_RUNTIME.artifactDigest)
  // Leases as in production: building a 100 MB body blocks this process, its heartbeats included,
  // for longer than a short lease.
  ;({ server, base } = await serve({ ...env, NODE_OPTIONS: "--max-old-space-size=1024" }))
})
const stop = async () => {
  const stopped = new Promise((resolve) => server?.once("exit", resolve))
  server?.kill("SIGTERM")
  await stopped
}
afterAll(async () => {
  server?.kill("SIGTERM")
  await Effect.runPromise(Scope.close(scope, Exit.void))
  proxy.close()
})

const leased = async (model: ModelSpec = newModel(), over: Partial<JobFile> = {}) => {
  const worker = newWorker(node, model)
  await cli("model", "add", file(model))
  await cli("enroll", file(worker.enrollmentRequest(iso())), "--operator", "alice")
  const { jobId } = await cli<{ jobId: string }>("job", "add", file(jobFor(model, over)))
  const ticket: Ticket = (await poll(worker)).body.assignment.ticket
  const beat = () => send(worker, "heartbeat", { ticketDigest: digestOf(ticket), progress: 0 })
  return { model, worker, ticket, jobId, beat }
}
const upload = async (worker: TestWorker, ticket: Ticket, resultDigest: string, body: Buffer) => {
  const fields = { ticketDigest: digestOf(ticket), resultDigest, size: body.length }
  const { url } = (await send(worker, "upload", fields)).body
  // On a connection of its own. Building the next body can block this process for as long as the store
  // keeps an idle connection, and an upload that begins as it is closed is lost. A worker tries again.
  const put = await fetch(url, { method: "PUT", body, headers: { connection: "close" } })
  expect(put.status).toBe(200)
}
const submit = async ({ worker, ticket, model }: Awaited<ReturnType<typeof leased>>) => {
  const body = run(ticket, model, iso())
  const { bytes, digest } = encodeResult(body)
  await upload(worker, ticket, digest, Buffer.from(bytes))
  return send(worker, "finalize", { envelope: worker.envelope(ticket, body) })
}

it("lists the models of the families a worker's builds are registered for, with sources", async () => {
  const [model, elsewhere] = [newModel(), { ...newModel(), runtimeFamily: "other-family" }]
  const unlisted = digestOf("a build that is not listed")
  for (const m of [model, elsewhere]) await cli("model", "add", file(m))
  const worker = newWorker(node, model)
  const ask = async (...runtimeBuilds: Array<string>) =>
    (await send(worker, "models", { runtimeBuilds })).body
  expect(await ask(FAKE_RUNTIME.artifactDigest)).toMatchObject({ reason: "unknown-key" })
  await cli("enroll", file(worker.enrollmentRequest(iso())), "--operator", "models")

  const offer = (modelSpec: ModelSpec) => ({ modelSpec, weightsSources: [] })
  expect(await ask(FAKE_RUNTIME.artifactDigest)).toEqual({ models: [offer(model)] })
  // On the worker's word alone, a build that is not on the manifest serves nothing.
  expect(await ask(unlisted)).toEqual({ models: [] })
  expect(await ask()).toEqual({ models: [] })
  // Registering a build is all it takes: no model changes for it (SPEC §4.5).
  await cli("runtime", "add", "other-family", unlisted)
  expect(await ask(unlisted)).toEqual({ models: [offer(elsewhere)] })
  // A family given by mistake can be put right.
  await cli("runtime", "add", "fake", unlisted)
  expect(await ask(unlisted)).toEqual({ models: [offer(model)] })
})

const big = () => ({ ...newModel(), contextSize: LIMITS.tokens + 1 })
const long = { maxTokens: LIMITS.tokens }
type Tokens = Execution["tokens"]
const n = LIMITS.tokens
/** The most values per byte: what costs a decoder most. */
const cheapest: Tokens = {
  ids: Array(n).fill(0),
  logprobs: Array(n).fill(0),
  top: Array(n).fill(Array(5).fill([0, 0])),
}
/** What a real runtime reports: every number in full. */
const id = () => Math.floor(Math.random() * 150_000)
const logprob = () => -20 * Math.random()
const real: Tokens = {
  ids: Array.from({ length: n }, id),
  logprobs: Array.from({ length: n }, logprob),
  top: Array.from({ length: n }, () => Array.from({ length: 5 }, () => [id(), logprob()] as const)),
}
/** A body that passes every check, with these tokens in each execution. */
const filled = ({ worker, ticket, model }: Awaited<ReturnType<typeof leased>>, tokens: Tokens) => {
  const legal = run(ticket, model, iso())
  const body = { ...legal, executions: legal.executions.map((e) => ({ ...e, tokens })) }
  return { ...encodeResult(body), envelope: worker.envelope(ticket, body) }
}

const MiB = 2 ** 20

it("takes the largest and the most hostile bodies in 1 GiB of heap, and answers others (SPEC §5.2)", async () => {
  const other = await leased()
  const [junk, costly, large] = [
    await leased(big(), long),
    await leased(big(), { ...long, samples: 14 }),
    await leased(big(), { ...long, samples: 3 }),
  ]
  const beating = setInterval(() => {
    for (const l of [other, junk, costly, large]) void l.beat()
  }, 1_000)
  try {
    // Tiny values that would cost gigabytes if they were ever parsed.
    const honest = filled(junk, cheapest)
    const header = honest.bytes.subarray(0, honest.bytes.indexOf(0x0a) + 1)
    const tiny = `{"tokens":[${"[],".repeat((60 * MiB) / 3)}[]]}\n`
    await upload(
      junk.worker,
      junk.ticket,
      honest.envelope.resultDigest,
      Buffer.concat([header, Buffer.from(tiny)]),
    )
    // Everything a decoder can be made to do, up to the limit, and wasted at the last byte.
    const wasted = filled(costly, cheapest)
    expect(wasted.bytes.length).toBeGreaterThan(120 * MiB)
    wasted.bytes[wasted.bytes.length - 2] = 0x20
    await upload(costly.worker, costly.ticket, wasted.digest, Buffer.from(wasted.bytes))
    const full = filled(large, real)
    expect(full.bytes.length).toBeGreaterThan(100 * MiB)
    await upload(large.worker, large.ticket, full.digest, Buffer.from(full.bytes))

    let running = true
    const submissions = [
      [junk, honest],
      [costly, wasted],
      [large, full],
    ] as const
    const answers = Promise.all(
      submissions.flatMap(([{ worker }, { envelope }]) =>
        Array.from({ length: 4 }, () => send(worker, "finalize", { envelope })),
      ),
    ).finally(() => {
      running = false
    })
    const waits: Array<number> = []
    const began = performance.now()
    while (running) {
      const asked = performance.now()
      expect((await other.beat()).status).toBe(200)
      waits.push(performance.now() - asked)
      await wait(0.02)
    }
    const took = performance.now() - began
    const bodies = (await answers).map((a) => a.body)
    const all = (part: object) => Array(4).fill(expect.objectContaining(part))
    expect(bodies.slice(0, 4)).toEqual(all({ reason: "execution 0: too many values" }))
    expect(bodies.slice(4, 8)).toEqual(all({ reason: "execution 27: not JSON" }))
    expect(bodies.slice(8)).toEqual(all({ verdict: "accepted" }))
    // A second at most, or as much longer as a busy machine takes for all of it. The second longest,
    // since the machine itself may stand still once; without the pauses each large body takes seconds.
    const [, second = 0] = waits.sort((a, b) => b - a)
    expect(second).toBeLessThan(Math.max(1_000, took / 12))
  } finally {
    clearInterval(beating)
  }
  expect(server?.exitCode).toBeNull()
}, 180_000)

it("a worker that hangs up on finalize still ends its ticket, after one body", async () => {
  const attacker = await leased(big(), long)
  const honest = await leased()
  const body = filled(attacker, cheapest)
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
    // Examining the body a second time would make it 2, on any machine. It is about 1.01.
    expect(ms).toBeLessThan(1.5 * oneBody)
    expect((await finalize()).body).toMatchObject({ verdict: "accepted" })
    expect(await cli("usage", attacker.jobId)).toMatchObject([{ outcome: "accepted" }])
  } finally {
    clearInterval(keep)
  }
})

describe("with short leases, and Postgres behind the proxy", () => {
  const start = async () => {
    const address = proxy.address()
    if (address === null || typeof address === "string") throw new Error("no port")
    ;({ server, base } = await serve({
      ...env,
      DATABASE_URL: env["DATABASE_URL"]?.replace(/:\d+\//, `:${address.port}/`),
      ACCEPT_SECONDS: String(LEASE_SECONDS),
      LEASE_SECONDS: String(LEASE_SECONDS),
    }))
  }
  beforeAll(async () => {
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r))
    await stop()
    await start()
  })

  it("a restart longer than a lease costs no worker its ticket (SPEC §5.5)", async () => {
    const held = await leased()
    await stop()
    await wait(LEASE_SECONDS + 2)
    await start()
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
})
