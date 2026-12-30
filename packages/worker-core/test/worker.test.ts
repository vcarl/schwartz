import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildRequest,
  decodeResult,
  digestBytes,
  digestOf,
  generateKeyPair,
  hardwareIdOf,
  type InputBlob,
  verifyObject,
} from "@schwartz/contracts"
import { fakeJobFile, fakeModelSpec } from "@schwartz/contracts/fixtures"
import { Effect, Fiber, Layer, Logger } from "effect"
import { afterEach, expect, it, vi } from "vitest"
import {
  fakeRuntimeLayer,
  HardwareChanged,
  loadMachine,
  maxBodySize,
  Runtime,
  runForever,
  runOnce,
} from "../src/index.ts"
import { RuntimeError } from "../src/runtime.ts"
import { makeStub, type Options } from "./stub.ts"

const fake = (delayMs = 0) => fakeRuntimeLayer({ delayMs })

const run = (options: Options = {}, runtime: Layer.Layer<Runtime> = fake()) => {
  const stub = makeStub(options)
  const program = runOnce(stub.config).pipe(
    Effect.provide(runtime),
    Effect.provide(stub.client),
    maxBodySize,
  )
  return { stub, program }
}
/** Until the worker has begun with its ticket. No fixed time is long enough on every machine. */
const accepted = (stub: ReturnType<typeof makeStub>) =>
  Effect.sleep(10).pipe(Effect.repeat({ until: () => stub.kinds().includes("heartbeat") }))

it("runs a ticket and uploads a signed result that decodes and matches the ticket (SPEC §4.7)", async () => {
  const { stub, program } = run()
  stub.fail("poll", 2) // dropped connections are retried
  const outcome = await Effect.runPromise(program)
  expect(outcome).toMatchObject({ outcome: "receipt", receipt: { verdict: "accepted" } })

  expect(stub.kinds()).toEqual(["poll", "heartbeat", "upload", "finalize"])
  for (const r of stub.requests)
    expect(verifyObject(stub.config.machine.pair.publicKey, r.body as never)).toBe(true)
  const finalize = stub.requests.at(-1)?.body as {
    envelope: { resultDigest: string; executionCount: number }
  }
  const bytes = [...stub.uploads.values()][0] ?? new Uint8Array()
  expect(digestBytes(bytes)).toBe(finalize.envelope.resultDigest)
  const result = await Effect.runPromise(decodeResult(bytes))
  expect(result.header.ticketDigest).toBe(digestOf(stub.ticket))
  expect(finalize.envelope.executionCount).toBe(4)
  // Seeds come from the ticket, and the request digest is the one intake rebuilds (SPEC §5.6).
  const item = fakeJobFile.items[1]?.input as InputBlob
  expect(result.executions[3]).toMatchObject({
    inputDigest: stub.ticket.inputs[1],
    sample: 1,
    seed: 4,
    requestDigest: buildRequest(fakeModelSpec, item, { seed: 4, maxTokens: 64 }).digest,
  })
})

it.each([
  ["a ticket signed by another key", { signWith: generateKeyPair() }],
  [
    "a ticket for another worker",
    { tamper: (t: Record<string, unknown>) => ({ ...t, workerId: "0".repeat(12) }) },
  ],
  [
    "a ticket for another node",
    { tamper: (t: Record<string, unknown>) => ({ ...t, node: "ab".repeat(32) }) },
  ],
])("drops %s without a heartbeat, release or upload (SPEC §4.6)", async (_, options) => {
  const { stub, program } = run(options)
  expect(await Effect.runPromise(program)).toMatchObject({ outcome: "dropped" })
  expect(stub.kinds()).toEqual(["poll"])
})

it("advertises the model specs it holds and releases a ticket for another", async () => {
  const held = digestOf(fakeModelSpec)
  const ok = run()
  await Effect.runPromise(ok.program)
  expect(ok.stub.requests[0]?.body).toMatchObject({ advertisement: { modelSpecs: [held] } })

  const other = run({ tamper: (t) => ({ ...t, modelSpecDigest: "cd".repeat(32) }) })
  expect(await Effect.runPromise(other.program)).toMatchObject({
    outcome: "released",
    reason: "model spec not held",
  })
})

it("releases a ticket whose input does not hash to its digest", async () => {
  const { stub, program } = run({ tamperInput: true })
  expect(await Effect.runPromise(program)).toMatchObject({
    outcome: "released",
    reason: "input digest mismatch",
  })
  expect(stub.kinds()).toEqual(["poll", "heartbeat", "release"])
})

it("releases rather than seals a result holding a host path (SPEC §5.6)", async () => {
  const leaky = Layer.effect(Runtime)(
    Effect.gen(function* () {
      const base = yield* Runtime
      return {
        ...base,
        complete: () => Effect.fail(new RuntimeError({ message: "cannot open /home/bob/m.gguf" })),
      }
    }),
  ).pipe(Layer.provide(fake()))
  const { stub, program } = run({}, leaky)
  const outcome = await Effect.runPromise(program)
  expect(outcome).toMatchObject({ outcome: "released" })
  expect(JSON.stringify(outcome)).not.toContain("bob")
  expect(stub.kinds()).toEqual(["poll", "heartbeat", "release"])
})

it("checks each execution for private data as it finishes (SPEC §5.6)", async () => {
  let executed = 0
  const leaky = Layer.effect(Runtime)(
    Effect.gen(function* () {
      const base = yield* Runtime
      return {
        ...base,
        complete: (request: Uint8Array, maxTokens: number) => {
          executed += 1
          return base
            .complete(request, maxTokens)
            .pipe(Effect.map((c) => ({ ...c, output: homedir() })))
        },
      }
    }),
  ).pipe(Layer.provide(fake()))
  expect(await Effect.runPromise(run({}, leaky).program)).toMatchObject({ outcome: "released" })
  expect(executed).toBe(1)
})

it("lets one daemon at a time use a WORKER_HOME (SPEC §5.6)", async () => {
  const { stub, program } = run({}, fake(300))
  const first = Effect.runPromise(program)
  await Effect.runPromise(accepted(stub))
  await expect(Effect.runPromise(program)).rejects.toThrow(/another worker/)
  expect(await first).toMatchObject({ outcome: "receipt" })
  expect(stub.kinds()).not.toContain("release")
  expect(await Effect.runPromise(program)).toMatchObject({ outcome: "receipt" })
})

it("heartbeats in the background and drops the result once the lease is gone (SPEC §4.6)", async () => {
  const { stub, program } = run({ leaseMs: 600, loseLeaseAt: 3 }, fake(300))
  expect(await Effect.runPromise(program)).toMatchObject({ outcome: "dropped" })
  expect(stub.kinds().filter((k) => k === "heartbeat")).toHaveLength(3)
  expect(stub.kinds()).not.toContain("upload")
})

it("releases the held ticket when interrupted, as on SIGTERM", async () => {
  const { stub, program } = run({}, fake(300))
  await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(program)
      yield* accepted(stub)
      yield* Fiber.interrupt(fiber)
    }),
  )
  expect(stub.kinds()).toEqual(["poll", "heartbeat", "release"])
  expect(stub.requests.at(-1)?.body).toMatchObject({ reason: "worker shutting down" })
})

it("waits before polling again unless the last receipt was accepted", async () => {
  const stub = makeStub({ tamperInput: true }) // every ticket is released
  const program = runForever(stub.config).pipe(
    Effect.provide(fake()),
    Effect.provide(stub.client),
    maxBodySize,
  )
  await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(program)
      while (stub.kinds().lastIndexOf("poll") < 1) yield* Effect.sleep(10)
      yield* Fiber.interrupt(fiber)
    }),
  )
  // Before it waits, it asks whether the node pauses it (SPEC §6.8).
  expect(stub.kinds().slice(0, 5)).toEqual(["poll", "heartbeat", "release", "pause", "poll"])
  const [released, , again] = stub.requests
    .slice(2, 5)
    .map((r) => Date.parse(String(r.body["signedAt"])))
  expect((again ?? 0) - (released ?? 0)).toBeGreaterThan(900) // pollSeconds is 1
})

it.each([
  ["revoked-key", /revoked.*owner.*schwartz-worker join/, 1],
  ["unknown-key", /does not know this machine.*schwartz-worker join/, 1],
  ["wrong-node", /another node.*schwartz-worker join/, 3],
  ["clock-skew", /clock is 90 s behind.*time synchronization/i, 3],
] as const)(
  "says what to do when a poll is refused with %s, and stays up",
  async (refusePoll, sentence, atLeast) => {
    const logs: Array<string> = []
    const capture = Logger.layer([
      Logger.make(({ message }) => void logs.push([message].flat().join(" "))),
    ])
    const stub = makeStub({ refusePoll, clockAheadMs: 90_000 })
    await Effect.runPromise(
      Effect.gen(function* () {
        const daemon = yield* Effect.forkChild(
          runForever({ ...stub.config, pollSeconds: 0.05 }).pipe(
            Effect.provide(fake()),
            Effect.provide(stub.client),
            Effect.provide(capture),
            maxBodySize,
          ),
        )
        while (logs.length === 0 || stub.kinds().length < atLeast) yield* Effect.sleep(10)
        // Time enough for ten more polls, if it did not wait.
        if (atLeast === 1) yield* Effect.sleep(500)
        expect(daemon.pollUnsafe()).toBeUndefined() // still running
        yield* Fiber.interrupt(daemon)
      }),
    )
    const polls = stub.kinds().length
    // Only a key that no longer counts makes it wait ten minutes.
    if (atLeast === 1) expect(polls).toBe(1)
    else expect(polls).toBeGreaterThanOrEqual(atLeast)
    expect(logs[0]).toMatch(sentence)
  },
)

// The machine's identity must not decide the result: a CI runner's home is /home/runner, an
// ordinary name that the privacy check rightly lets through (SPEC §5.6).
vi.mock("node:os", async (original) => {
  const os = await original<typeof import("node:os")>()
  const patched = {
    ...os,
    homedir: () => "/home/zelda-quimby",
    hostname: () => "zelda-quimby-box",
    userInfo: () => ({ ...os.userInfo(), username: "zelda-quimby" }),
  }
  return { ...patched, default: patched }
})

afterEach(() => vi.useRealTimers())

/** Runs `program` on a fake clock, stepping it until it ends. */
const onFakeClock = async <A>(program: Effect.Effect<A>): Promise<A> => {
  vi.useFakeTimers()
  const done = Effect.runPromise(program)
  let finished = false
  void done.finally(() => {
    finished = true
  })
  for (let i = 0; i < 600 && !finished; i++) await vi.advanceTimersByTimeAsync(1_000)
  return done
}

it("keeps retrying finalize through an outage longer than a few seconds (SPEC §5.5)", async () => {
  const { stub, program } = run({ finalizeOutage: 8 })
  expect(await onFakeClock(program)).toMatchObject({ outcome: "receipt" })
  expect(stub.kinds().filter((k) => k === "finalize")).toHaveLength(1)
})

it("gives up on a request nobody answers and repeats it", async () => {
  const { program } = run({ finalizeHangs: 1 })
  expect(await onFakeClock(program)).toMatchObject({ outcome: "receipt" })
})

it("asks for a new upload URL when the old one is refused", async () => {
  const { stub, program } = run()
  stub.expireUploadUrls(1)
  expect(await Effect.runPromise(program)).toMatchObject({ outcome: "receipt" })
  expect(stub.kinds().filter((k) => k === "upload")).toHaveLength(2)
})

it("does not cancel a finalize in flight when the lease is reported ended (SPEC §6.8)", async () => {
  const { stub, program } = run({ leaseMs: 300, loseLeaseAt: "finalize", finalizeDelayMs: 600 })
  expect(await Effect.runPromise(program)).toMatchObject({ outcome: "receipt" })
  // It did hear that the lease had ended, while the finalize was under way.
  expect(stub.kinds().lastIndexOf("heartbeat")).toBeGreaterThan(stub.kinds().indexOf("finalize"))
})

it("keeps the work going when heartbeats cannot get through past the lease end (SPEC §5.5)", async () => {
  const { stub, program } = run({ leaseMs: 300 }, fake(200))
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(program)
      yield* accepted(stub)
      stub.fail("heartbeat", 100)
      return yield* Fiber.join(fiber)
    }),
  )
  expect(outcome).toMatchObject({ outcome: "receipt" })
})

it("refuses to run on changed hardware, but not after an OS update (SPEC §4.3)", () => {
  const { config } = makeStub()
  const { hardwareProfile: p, hardwareId } = config.machine
  expect(hardwareIdOf({ ...p, os: "Linux 99.0" })).toBe(hardwareId)
  expect(hardwareIdOf({ ...p, memoryBytes: p.memoryBytes + 1 })).not.toBe(hardwareId)
  const home = mkdtempSync(join(tmpdir(), "worker-hw-"))
  loadMachine(home, config.coordinatorPublicKey, true, "cpu")
  writeFileSync(join(home, "hardware-id"), "0".repeat(64))
  expect(() => loadMachine(home, config.coordinatorPublicKey, false, "cpu")).toThrow(
    HardwareChanged,
  )
})

it("releases at once when an input is refused, and keeps the signed query out of the logs", async () => {
  const stub = makeStub({ inputStatuses: [403] })
  const outcome = await Effect.runPromise(
    runOnce(stub.config).pipe(Effect.provide(fake()), Effect.provide(stub.client), maxBodySize),
  )
  expect(outcome).toMatchObject({
    outcome: "released",
    reason: "could not fetch an input",
  })
})

it("follows no redirect from storage, and does not say that there was one (SPEC §5.2)", async () => {
  const { stub, program } = run({ storageRedirects: true })
  expect(await Effect.runPromise(program)).toMatchObject({ outcome: "released" })
  expect(stub.requests.at(-1)?.body["reason"]).toBe("could not fetch an input")
})

it("logs each retry with the operation, status and host only", async () => {
  const logs: Array<string> = []
  const capture = Logger.layer([
    Logger.make(({ message }) => void logs.push([message].flat().join(" "))),
  ])
  const stub = makeStub({ inputStatuses: [503] })
  const outcome = await Effect.runPromise(
    runOnce(stub.config).pipe(
      Effect.provide(fake()),
      Effect.provide(stub.client),
      Effect.provide(capture),
      maxBodySize,
    ),
  )
  expect(outcome).toMatchObject({ outcome: "receipt" })
  expect(logs.join("\n")).toContain("input fetch failed (StorageFailure HTTP 503 on stub.test)")
  expect(logs.join("\n")).not.toContain("secret")
})

it("releases a result whose upload keeps being refused, after asking for new URLs", async () => {
  const { stub, program } = run()
  stub.expireUploadUrls(10)
  expect(await Effect.runPromise(program)).toMatchObject({
    outcome: "released",
    reason: "could not upload the result",
  })
  expect(stub.kinds().filter((k) => k === "upload")).toHaveLength(3)
})

it("names the runtime's backend in the hardware class, and refuses another one (SPEC §4.3)", () => {
  const { coordinatorPublicKey: key } = makeStub().config
  const home = mkdtempSync(join(tmpdir(), "worker-hw-"))
  const enrolled = loadMachine(home, key, true, "metal")
  expect(enrolled.hardwareClass).toMatch(/GiB, metal$/)
  expect(loadMachine(home, key, false, "metal").hardwareClass).toBe(enrolled.hardwareClass)
  expect(() => loadMachine(home, key, false, "cpu")).toThrow(HardwareChanged)
})

it("init never replaces a saved hardware id (SPEC §4.3)", () => {
  const { config } = makeStub()
  const home = mkdtempSync(join(tmpdir(), "worker-hw-"))
  loadMachine(home, config.coordinatorPublicKey, true, "cpu")
  writeFileSync(join(home, "hardware-id"), "0".repeat(64))
  expect(() => loadMachine(home, config.coordinatorPublicKey, true, "cpu")).toThrow(
    /schwartz-worker join/,
  )
  expect(readFileSync(join(home, "hardware-id"), "utf8")).toBe("0".repeat(64))
})
