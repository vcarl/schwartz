/** What a worker says when it gets no work, and why (SPEC §5.6, §6.8). */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { canonicalBytes, digestBytes, digestOf, type ModelSpec } from "@schwartz/contracts"
import { fakeModelSpec } from "@schwartz/contracts/fixtures"
import { Effect, Fiber, Layer, Logger } from "effect"
import { expect, it } from "vitest"
import {
  enroll,
  fakeRuntimeLayer,
  maxBodySize,
  Runtime,
  runForever,
  runOnce,
} from "../src/index.ts"
import { idleModels } from "../src/models.ts"
import {
  dropModelSpec,
  knownModelSpecs,
  knownSources,
  oldModelSpecs,
  saveModelSpec,
  weightsPath,
} from "../src/weights.ts"
import { makeStub, type Options } from "./stub.ts"

const temp = () => mkdtempSync(join(tmpdir(), "idle-test-"))
const weights = digestBytes(Buffer.from("weights"))
const spec: ModelSpec = { ...fakeModelSpec, name: "one", weightsDigests: [weights] }
const source = (host: string) => ({
  digest: weights,
  size: 7,
  url: `https://${host}/model.gguf`,
})
const putWeights = (home: string) => {
  mkdirSync(join(home, "weights"), { recursive: true })
  writeFileSync(weightsPath(home, weights), "weights")
}
/** As a worker saved it before the limit, the builds and the sources left the spec. */
const saveOld = (home: string, maxTokens = 64) => {
  const old = {
    ...spec,
    maxTokens,
    runtimeBuilds: ["ab".repeat(32)],
    weightsSources: [source("example.org")],
  }
  mkdirSync(join(home, "models"), { recursive: true })
  writeFileSync(join(home, "models", `${digestOf(old)}.json`), canonicalBytes(old))
  return digestOf(old)
}
const runtime = { family: "fake", artifactDigest: "cd".repeat(32) }
const reasons = (home: string, offered: Array<ModelSpec>, advertised?: ReadonlyArray<string>) =>
  idleModels(home, runtime, new Set(offered.map((o) => digestOf(o))), advertised)

it("keeps the weights of a model saved in the old format until it is chosen again", () => {
  const home = temp()
  putWeights(home)
  const [a, b] = [saveOld(home), saveOld(home, 128)]
  expect(knownModelSpecs(home).size).toBe(0)
  expect([...oldModelSpecs(home).keys()].sort()).toEqual([a, b].sort())
  expect(reasons(home, [spec])).toEqual([
    expect.stringMatching(/^one .*chosen again with .*nothing is downloaded again/),
    expect.stringMatching(/^one /),
  ])
  // Another model goes, and with it only what no old one needs.
  dropModelSpec(home, saveModelSpec(home, { ...spec, weightsDigests: ["ef".repeat(32)] }))
  const partly = { ...spec, name: "two", weightsDigests: [weights, "ef".repeat(32)] }
  mkdirSync(join(home, "models"), { recursive: true })
  const digest = digestOf(partly)
  writeFileSync(join(home, "models", `${digest}.json`), canonicalBytes(partly))
  dropModelSpec(home, digest)
  expect(existsSync(weightsPath(home, weights))).toBe(true)

  saveModelSpec(home, spec)
  expect(oldModelSpecs(home).size).toBe(0)
  expect(existsSync(weightsPath(home, weights))).toBe(true)
  expect(reasons(home, [spec])).toEqual([])
  // One that is never chosen again can be dropped, weights and all.
  const other = temp()
  putWeights(other)
  dropModelSpec(other, saveOld(other))
  expect(existsSync(weightsPath(other, weights))).toBe(false)
})

it("names what keeps each chosen model idle", () => {
  const home = temp()
  expect(reasons(home, [])).toEqual([expect.stringContaining("no model is chosen")])
  expect(reasons(home, [], ["ab".repeat(32)])).toEqual([])
  const digest = saveModelSpec(home, spec)
  const [only] = reasons(home, [])
  // Its build may well be registered, and the models not added yet: the node does not say which.
  // For a person to tell another: no command to pass on.
  expect(only).toContain(runtime.artifactDigest)
  expect(only).toContain("`runtime add-supported`")
  expect(only).not.toContain("runtime add ")
  expect(reasons(home, [fakeModelSpec])).toEqual([expect.stringContaining("does not offer it")])
  expect(reasons(home, [spec])).toEqual([expect.stringContaining("weights add")])
  saveModelSpec(home, spec, [source("example.org")])
  expect(reasons(home, [spec])).toEqual([expect.stringContaining("not here yet")])
  putWeights(home)
  expect(reasons(home, [spec], [digest])).toEqual([])
  expect(reasons(home, [spec], [])).toEqual([
    expect.stringMatching(/did not load: the worker's log says why, and when it is tried again/),
  ])
  saveModelSpec(home, { ...spec, name: "other", runtimeFamily: "mlx" })
  expect(reasons(home, [spec])).toEqual([
    expect.stringMatching(/^other .*needs the runtime mlx, and this machine has fake/),
  ])
})

/** A runtime that advertises what `modelSpecs` returns. */
const advertising = (modelSpecs: () => ReadonlyArray<string>) =>
  Layer.effect(Runtime)(Effect.map(Runtime, (base) => ({ ...base, modelSpecs }))).pipe(
    Layer.provide(fakeRuntimeLayer({ delayMs: 0 })),
  )
const captured = () => {
  const logs: Array<string> = []
  return {
    logs,
    layer: Logger.layer([Logger.make(({ message }) => void logs.push([message].flat().join(" ")))]),
  }
}

it("the daemon says it when it changes, not on every poll, and takes over new sources", async () => {
  const { logs, layer } = captured()
  const held: Array<string> = []
  // The download it starts never gets anywhere. The node offers no update.
  const fetch = ((url: URL, { signal }: { signal: AbortSignal }) =>
    new Promise((resolve, reject) => {
      if (String(url).includes("/updates/")) resolve(new Response(null, { status: 404 }))
      signal.addEventListener("abort", () => reject(signal.reason))
    })) as unknown as typeof globalThis.fetch
  const stub = makeStub({
    idle: () => true,
    models: () => [{ modelSpec: spec, weightsSources: [source("new.example")] }],
  })
  const { home } = stub.config
  const digest = saveModelSpec(home, spec, [source("old.example")])
  const polls = () => stub.kinds().filter((k) => k === "poll").length
  await Effect.runPromise(
    Effect.gen(function* () {
      const daemon = yield* Effect.forkChild(
        runForever({ ...stub.config, fetch, pollSeconds: 0.02 }),
      )
      while (polls() < 10) yield* Effect.sleep(10)
      expect(logs.filter((l) => l.includes("no work here"))).toEqual([
        expect.stringMatching(/one \(.*not here yet/),
      ])
      expect(knownSources(home, digest)).toEqual([source("new.example")])
      // Asked once, not on every poll.
      expect(stub.kinds().filter((k) => k === "models")).toHaveLength(1)

      putWeights(home)
      held.push(digest)
      const then = polls()
      while (polls() < then + 5) yield* Effect.sleep(10)
      expect(logs.filter((l) => l.includes("can get work here now"))).toHaveLength(1)
      expect(logs.filter((l) => l.includes("no work here"))).toHaveLength(1)
      yield* Fiber.interrupt(daemon)
    }).pipe(
      Effect.provide(advertising(() => held)),
      Effect.provide(stub.client),
      Effect.provide(layer),
      maxBodySize,
    ),
  )
})

it("the daemon outlives a disk that takes no new sources, and says so once (SPEC §5.4)", async () => {
  const { logs, layer } = captured()
  const stub = makeStub({
    idle: () => true,
    models: () => [{ modelSpec: spec, weightsSources: [source("new.example")] }],
  })
  const { home } = stub.config
  putWeights(home)
  const digest = saveModelSpec(home, spec, [source("old.example")])
  // Nobody can write a file where a directory is, not even root.
  mkdirSync(join(home, "models", `${digest}.sources.json.tmp`))
  const polls = () => stub.kinds().filter((k) => k === "poll").length
  await Effect.runPromise(
    Effect.gen(function* () {
      const daemon = yield* Effect.forkChild(runForever({ ...stub.config, pollSeconds: 0.02 }))
      yield* Effect.raceFirst(
        Fiber.join(daemon),
        Effect.gen(function* () {
          while (polls() < 5) yield* Effect.sleep(10)
        }),
      )
      yield* Fiber.interrupt(daemon)
    }).pipe(
      Effect.provide(advertising(() => [digest])),
      Effect.provide(stub.client),
      Effect.provide(layer),
      maxBodySize,
    ),
  )
  expect(logs.filter((l) => l.includes("could not save"))).toEqual([
    expect.stringMatching(/^could not save where to download one from: .*EISDIR/),
  ])
  expect(knownSources(home, digest)).toEqual([source("old.example")])
})

/** Runs the daemon until `done`, and returns its log with the fields of each line. */
const daemonLog = async (stub: ReturnType<typeof makeStub>, done: () => boolean) => {
  const lines: Array<string> = []
  const logger = Logger.map(Logger.formatLogFmt, (line) => void lines.push(line))
  await Effect.runPromise(
    Effect.gen(function* () {
      const daemon = yield* Effect.forkChild(runForever({ ...stub.config, pollSeconds: 0.02 }))
      while (!done()) yield* Effect.sleep(10)
      yield* Fiber.interrupt(daemon)
    }).pipe(
      Effect.provide(fakeRuntimeLayer({ delayMs: 0 })),
      Effect.provide(stub.client),
      Effect.provide(Logger.layer([logger])),
      maxBodySize,
    ),
  )
  return lines
}
const counting = (stub: { kinds: () => ReadonlyArray<string> }) => (kind: string) =>
  stub.kinds().filter((k) => k === kind).length

it("asks for pauses at the start and after a failure, and says each with why (SPEC §4.6)", async () => {
  const until = "2027-01-01T00:00:00.000Z"
  const pause = (name: string) => ({ model: { digest: weights, name }, failures: 3, until })
  let count = (_: string) => 0
  // One ticket, once the first question got its answer. It fails.
  const stub = makeStub({
    tamperInput: true,
    idle: () => count("pause") === 0 || count("release") > 0,
    pauses: () => (count("release") === 0 ? [] : [pause("one"), pause("two")]),
  })
  count = counting(stub)
  // The first question gets no answer, so it is asked again.
  stub.fail("pause", 1)
  let then = Number.POSITIVE_INFINITY
  const lines = await daemonLog(stub, () => {
    if (count("release") > 0) then = Math.min(then, count("poll"))
    return count("poll") >= then + 5
  })
  expect(count("pause")).toBe(2)
  const said = lines.filter((l) => l.includes("gives this machine no jobs"))
  expect(said).toEqual([
    expect.stringContaining(`for one until ${until}: its last 3 jobs`),
    expect.stringContaining(`for two until ${until}: its last 3 jobs`),
  ])
  expect(lines.filter((l) => l.includes('message="ticket finished"'))).toEqual([
    expect.stringMatching(/outcome=released.*reason="?input digest mismatch/),
  ])
})

it("asks a node that knows no pauses only once (SPEC §6.8)", async () => {
  const stub = makeStub({ idle: () => true, noPause: true })
  const count = counting(stub)
  await daemonLog(stub, () => count("poll") >= 6)
  expect(count("pause")).toBe(1)
})

it("logs which check a rejected result failed (SPEC §4.6)", async () => {
  let count = (_: string) => 0
  const stub = makeStub({ rejects: true, idle: () => count("finalize") > 0 })
  count = counting(stub)
  const lines = await daemonLog(stub, () => count("pause") > 0)
  expect(lines.filter((l) => l.includes('message="ticket finished"'))).toEqual([
    expect.stringMatching(/outcome=receipt.*verdict=rejected.*failedCheck=runtime/),
  ])
})

const onOldNode: Options = { oldNode: true }
const updateIt = /does not know this version of the worker.*ask its owner to update it/

it("says that a node older than this worker has to be updated (SPEC §6.8)", async () => {
  const { logs, layer } = captured()
  const stub = makeStub(onOldNode)
  const outcome = await Effect.runPromise(
    runOnce(stub.config).pipe(
      Effect.provide(fakeRuntimeLayer({ delayMs: 0 })),
      Effect.provide(stub.client),
      Effect.provide(layer),
      maxBodySize,
    ),
  )
  expect(outcome).toBeNull()
  // At once: asking the same node again changes nothing.
  expect(logs).toEqual([expect.stringMatching(updateIt)])

  const { machine, coordinatorUrl, coordinatorPublicKey } = stub.config
  const joining = await Effect.runPromise(
    enroll({
      machine,
      coordinatorUrl,
      coordinatorPublicKey,
      workerBuild: "ab".repeat(32),
      token: "A".repeat(22),
      pollMs: 1,
      say: () => {},
    }).pipe(Effect.provide(stub.client)),
  )
  expect(joining).toMatchObject({ outcome: "failed", advice: expect.stringMatching(updateIt) })
})
