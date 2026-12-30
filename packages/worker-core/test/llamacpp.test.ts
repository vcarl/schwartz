/** The llama.cpp runtime against the stand-in server; no model runs. */
import { execFileSync, spawn } from "node:child_process"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  buildRequest,
  decodeResult,
  digestBytes,
  digestOf,
  type InputBlob,
  type ModelSpec,
} from "@schwartz/contracts"
import { FAKE_WORKER_BUILD } from "@schwartz/contracts/fixtures"
import { Effect, Exit, Layer, Logger, Scope } from "effect"
import { afterEach, expect, it, vi } from "vitest"
import {
  addModelSpec,
  addWeights,
  buildDigest,
  ggufSet,
  llamacppRuntimeLayer,
  maxBodySize,
  Runtime,
  readGgufHeader,
  runOnce,
} from "../src/index.ts"
import { listedDevices, withdrawalMs } from "../src/llamacpp.ts"
import { lockHome } from "../src/lock.ts"
import { startServer } from "../src/supervisor.ts"
import { installStandIn, STAND_IN_TEMPLATE, standInGguf } from "../src/testing/index.ts"
import { makeStub } from "./stub.ts"

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const temp = () => mkdtempSync(join(tmpdir(), "llamacpp-test-"))
const running = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const until = async (what: () => boolean) => {
  for (let i = 0; i < 200 && !what(); i++) await new Promise((r) => setTimeout(r, 50))
  expect(what()).toBe(true)
}

/** A worker home that holds the stand-in's weights and model spec, and a runtime layer for it. */
const setUp = async (home = temp(), change: Partial<ModelSpec> = {}) => {
  const standIn = await installStandIn(temp())
  const modelSpec = { ...standIn.modelSpec, ...change }
  await addWeights(home, standIn.weightsFile)
  const file = join(home, "spec.json")
  writeFileSync(file, JSON.stringify(modelSpec, null, 2))
  await addModelSpec(home, file)
  const layer = llamacppRuntimeLayer({
    home,
    runtimeDir: standIn.env.RUNTIME_DIR,
    server: standIn.env.LLAMA_SERVER,
    graceMs: 500,
  })
  return { standIn, modelSpec, layer, home }
}

const ask = (spec: ModelSpec, content: string) =>
  buildRequest(spec, { kind: "input", messages: [{ role: "user", content }] } as InputBlob, {
    seed: 1,
    maxTokens: 64,
  }).bytes

it("runs a whole ticket and seals a result that decodes (SPEC §5.6)", async () => {
  vi.stubEnv("STAND_IN_BOOT_MS", "600")
  const prepared = await installStandIn(temp())
  const stub = makeStub({ modelSpec: prepared.modelSpec, runtimeBuild: prepared.runtimeBuild })
  const { layer, modelSpec } = await setUp(stub.config.home)
  expect(digestOf(modelSpec)).toBe(digestOf(prepared.modelSpec))
  const outcome = await Effect.runPromise(
    runOnce(stub.config).pipe(Effect.provide(layer), Effect.provide(stub.client), maxBodySize),
  )
  expect(outcome).toMatchObject({ outcome: "receipt" })
  const bytes = [...stub.uploads.values()][0] ?? new Uint8Array()
  const { header, executions } = await Effect.runPromise(decodeResult(bytes))
  expect(header).toMatchObject({
    runtime: { family: "llamacpp", backend: "cpu", artifactDigest: prepared.runtimeBuild },
    weightsDigests: modelSpec.weightsDigests,
    chatTemplateDigest: modelSpec.chatTemplateDigest,
  })
  expect(executions.map((e) => e.output)).toEqual([
    "tangerine",
    "tangerine",
    "I do not know",
    "I do not know",
  ])
  // Nine letters and the end of turn.
  expect(executions[0]?.tokens.ids).toHaveLength(10)
  expect(header.workerBuild).not.toBe(FAKE_WORKER_BUILD)
  expect(executions[0]?.peakMemoryBytes).toBeGreaterThan(0)
})

it("releases a ticket whose template is not the spec's before any input runs (SPEC §5.6)", async () => {
  vi.stubEnv("STAND_IN_TEMPLATE", "{{ other }}")
  const prepared = await installStandIn(temp())
  const stub = makeStub({ modelSpec: prepared.modelSpec, runtimeBuild: prepared.runtimeBuild })
  const { layer } = await setUp(stub.config.home)
  const outcome = await Effect.runPromise(
    runOnce(stub.config).pipe(Effect.provide(layer), Effect.provide(stub.client), maxBodySize),
  )
  expect(outcome).toMatchObject({
    outcome: "released",
    reason: "runtime failed to load: the chat template is not the spec's",
  })
})

it("advertises only specs whose weights are held and whose family matches", async () => {
  const { layer, modelSpec, home, standIn } = await setUp()
  for (const change of [{ weightsDigests: ["ab".repeat(32)] }, { runtimeFamily: "mlx" }]) {
    const file = join(home, "other.json")
    writeFileSync(file, JSON.stringify({ ...modelSpec, ...change }))
    await addModelSpec(home, file)
  }
  const held = await Effect.runPromise(
    Effect.map(Runtime, (r) => r.modelSpecs()).pipe(Effect.provide(layer)),
  )
  expect(held).toEqual([digestOf(modelSpec)])
  // Hard link: the cache takes no space.
  const cached = join(home, "weights", modelSpec.weightsDigests[0] ?? "")
  expect(statSync(cached).ino).toBe(statSync(standIn.weightsFile).ino)
})

it("runs a model split over several files, and refuses an incomplete set", async () => {
  const dir = temp()
  const names = [1, 2, 3].map((n) => join(dir, `big-0000${n}-of-00003.gguf`))
  names.forEach((name, no) => {
    writeFileSync(name, standInGguf(undefined, { no, count: 3 }))
  })
  const files = ggufSet(names[0] ?? "")
  expect(files).toEqual(names)
  expect(() => ggufSet(names[1] ?? "")).toThrow(/first file/)
  expect(() => ggufSet(join(dir, "big-00001-of-00004.gguf"))).toThrow(/00001-of-00004.*missing/)

  const home = temp()
  const digests: Array<string> = []
  for (const file of files) digests.push(await addWeights(home, file))
  const { layer, modelSpec } = await setUp(home)
  // The spec may name them in any order; the header records that order (intake check 5).
  const split = { ...modelSpec, weightsDigests: [...digests].reverse() }
  await Effect.runPromise(
    Effect.gen(function* () {
      const runtime = yield* Runtime
      const loaded = yield* runtime.load(split)
      expect(loaded.weightsDigests).toEqual(split.weightsDigests)
      expect((yield* runtime.complete(ask(split, "Repeat this word: plum"), 64)).output).toBe(
        "plum",
      )
      const incomplete = { ...split, weightsDigests: digests.slice(0, 2) }
      expect(yield* Effect.flip(runtime.load(incomplete))).toMatchObject({
        message: "the weights are not one complete set of GGUF files",
        mismatch: true,
      })
    }).pipe(Effect.provide(layer)),
  )
})

it("copies weights for a container, where the file is on another disk", async () => {
  const home = temp()
  const { weightsFile } = await installStandIn(temp())
  const digest = await addWeights(home, weightsFile, true)
  expect(readFileSync(join(home, "weights", digest)).equals(readFileSync(weightsFile))).toBe(true)
  expect(lstatSync(join(home, "weights", digest)).isSymbolicLink()).toBe(false)
})

it("says how to make an unreadable file readable", async () => {
  const { weightsFile } = await installStandIn(temp())
  chmodSync(weightsFile, 0)
  const said = /stand-in.gguf cannot be read by the worker.*chmod a\+r/
  await expect(addWeights(temp(), weightsFile, true)).rejects.toThrow(said)
  await expect(addModelSpec(temp(), weightsFile)).rejects.toThrow(said)
})

it("refuses weights that changed in the cache (SPEC §5.6)", async () => {
  const { layer, modelSpec, standIn } = await setUp()
  writeFileSync(standIn.weightsFile, standInGguf("changed")) // the same inode as the cache's
  const load = Effect.flatMap(Runtime, (r) => r.load(modelSpec)).pipe(Effect.provide(layer))
  await expect(Effect.runPromise(load)).rejects.toThrow("the weights do not match their digest")
})

it("stays warm between jobs, restarts for another spec, and survives a request that kills it", async () => {
  vi.stubEnv("STAND_IN_CRASH_ON", "boom")
  const { layer, modelSpec, standIn } = await setUp()
  const other = { ...modelSpec, contextSize: 2048 }
  await Effect.runPromise(
    Effect.gen(function* () {
      const runtime = yield* Runtime
      /** The process ids of the server that runs after this load, and of its watchdog. */
      const serverFor = (spec: ModelSpec) =>
        runtime.load(spec).pipe(
          Effect.map(() =>
            execFileSync("ps", ["-axwwo", "pid=,command="], { encoding: "utf8" })
              .split("\n")
              .filter((line) => line.includes(standIn.env.RUNTIME_DIR) && line.includes("--port"))
              .map((line) => line.trim().split(" ")[0])
              .sort(),
          ),
        )
      const answer = (content: string) => runtime.complete(ask(modelSpec, content), 64)
      const first = yield* serverFor(modelSpec)
      expect(first).toHaveLength(2)
      expect(yield* serverFor(modelSpec)).toEqual(first)
      const second = yield* serverFor(other)
      expect(second).toHaveLength(2)
      expect(second.filter((pid) => first.includes(pid))).toEqual([])

      const ok = yield* answer("[[think]]\nRepeat this word: plum")
      expect(ok).toMatchObject({
        output: "plum",
        reasoning: "Hmm.",
        rawOutput: "Hmm.plum",
        finishReason: "stop",
      })
      // The reasoning tags and the end of turn are there too.
      expect(ok.tokens.ids).toHaveLength(ok.usage.completionTokens ?? 0)
      // Not the first half of a split character: the counts show the gap.
      const split = yield* answer("Repeat this word: 🍊")
      expect(split).toMatchObject({ output: "🍊", usage: { completionTokens: 3 } })
      expect(split.tokens.ids).toHaveLength(2)
      // Three failures of one execution are the end of it, but not of the runtime.
      expect(yield* Effect.flip(answer("boom"))).toMatchObject({
        _tag: "RuntimeGone",
        message: "failed 3 times in a row: the runtime crashed or dropped the request",
      })
      expect((yield* answer("Repeat this word: fig")).output).toBe("fig")
    }).pipe(Effect.provide(layer)),
  )
}, 30_000)

/** A one-execution job against the stand-in with these switches. */
const runSingle = async (switches: Record<string, string>) => {
  for (const [name, value] of Object.entries(switches)) vi.stubEnv(name, value)
  const { modelSpec, runtimeBuild } = await installStandIn(temp())
  const stub = makeStub({ modelSpec, runtimeBuild, single: true })
  const { layer } = await setUp(stub.config.home)
  const outcome = await Effect.runPromise(
    runOnce(stub.config).pipe(Effect.provide(layer), Effect.provide(stub.client), maxBodySize),
  )
  return { stub, outcome }
}

it.each([
  ["STAND_IN_CRASH_ON", "the runtime crashed or dropped the request"],
  ["STAND_IN_FAIL_ON", "the runtime answered with HTTP 500: server_error"],
])("releases a job of one execution after three failures, and says why: %s", async (name, why) => {
  const { stub, outcome } = await runSingle({ [name]: "tangerine" })
  expect(outcome).toMatchObject({
    outcome: "released",
    reason: `input ${stub.ticket.inputs[0]}, sample 0: failed 3 times in a row: ${why}`,
  })
  expect(stub.uploads.size).toBe(0)
})

it.each(["STAND_IN_CRASH_ON", "STAND_IN_FAIL_ON"])(
  "runs an execution again after a failure and records only the answer: %s (SPEC §5.6)",
  async (name) => {
    const once = join(temp(), "failed")
    const { stub, outcome } = await runSingle({ [name]: "tangerine", STAND_IN_FAIL_ONCE: once })
    expect(outcome).toMatchObject({ outcome: "receipt" })
    expect(existsSync(once)).toBe(true)
    const bytes = [...stub.uploads.values()][0] ?? new Uint8Array()
    const { executions } = await Effect.runPromise(decodeResult(bytes))
    expect(executions).toHaveLength(1)
    expect(executions[0]).toMatchObject({ output: "tangerine", error: null })
  },
)

it("withdraws a spec for a while after a load failure that may pass (SPEC §5.6)", async () => {
  const logs: Array<string> = []
  const capture = Logger.layer([
    Logger.make(({ message }) => void logs.push([message].flat().join(" "))),
  ])
  let now = Date.now()
  vi.spyOn(Date, "now").mockImplementation(() => now)
  const { layer, modelSpec } = await setUp()
  await Effect.runPromise(
    Effect.gen(function* () {
      const runtime = yield* Runtime
      const minute = 60_000
      /** Loads, which fails, and expects the spec back after exactly this long. */
      const failsFor = Effect.fnUntraced(function* (minutes: number) {
        vi.stubEnv("STAND_IN_FAIL_ON", "hi") // the load probe
        yield* Effect.flip(runtime.load(modelSpec))
        now += minutes * minute - 1
        expect(runtime.modelSpecs()).toEqual([])
        now += 1
        expect(runtime.modelSpecs()).toEqual([digestOf(modelSpec)])
      })
      yield* failsFor(10)
      yield* failsFor(20)
      vi.stubEnv("STAND_IN_FAIL_ON", "")
      yield* runtime.load(modelSpec)
      yield* Effect.exit(runtime.load({ ...modelSpec, contextSize: 2048 })) // stops the warm one
      yield* failsFor(10)
    }).pipe(Effect.provide(layer), Effect.provide(capture)),
  )
  const back = new Date(now).toISOString()
  expect(logs.filter((l) => l.includes("withdrawn"))).toHaveLength(3)
  expect(logs.join("\n")).toContain(
    `model spec ${digestOf(modelSpec)} withdrawn: the runtime gave no usable answer to v1/chat/completions; advertised again at ${back}`,
  )
  expect(withdrawalMs(9)).toBe(24 * 60 * 60_000)
  expect(withdrawalMs(5_000)).toBe(24 * 60 * 60_000)
})

it("stops advertising a spec whose template is not the one it names until its files change (SPEC §5.6)", async () => {
  const { layer, modelSpec, home } = await setUp(temp(), { chatTemplateDigest: "ab".repeat(32) })
  await Effect.runPromise(
    Effect.gen(function* () {
      const runtime = yield* Runtime
      expect(runtime.modelSpecs()).toEqual([digestOf(modelSpec)])
      yield* Effect.flip(runtime.load(modelSpec))
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 7 * 24 * 60 * 60_000)
      expect(runtime.modelSpecs()).toEqual([])
      yield* Effect.promise(() => addModelSpec(home, join(home, "spec.json")))
      expect(runtime.modelSpecs()).toEqual([digestOf(modelSpec)])
    }).pipe(Effect.provide(layer)),
  )
})

it("releases a ticket whose weights changed while it ran, and loads them again for the next", async () => {
  const prepared = await installStandIn(temp())
  const stub = makeStub({ modelSpec: prepared.modelSpec, runtimeBuild: prepared.runtimeBuild })
  const { layer, modelSpec } = await setUp(stub.config.home)
  const cached = join(stub.config.home, "weights", modelSpec.weightsDigests[0] ?? "")
  let touch = true
  const touching = Layer.effect(Runtime)(
    Effect.map(Runtime, (base) => ({
      ...base,
      complete: (request: Uint8Array, maxTokens: number) => {
        if (touch) utimesSync(cached, 1, 1)
        touch = false
        return base.complete(request, maxTokens)
      },
    })),
  ).pipe(Layer.provide(layer))
  await Effect.runPromise(
    Effect.gen(function* () {
      expect(yield* runOnce(stub.config)).toMatchObject({
        outcome: "released",
        reason: expect.stringContaining("the weights changed while the ticket ran"),
      })
      expect(yield* runOnce(stub.config)).toMatchObject({ outcome: "receipt" })
    }).pipe(Effect.provide(touching), Effect.provide(stub.client), maxBodySize),
  )
})

it("fails an execution over the context without restarting", async () => {
  const { layer, modelSpec } = await setUp(temp(), { contextSize: 200 })
  const failure = await Effect.runPromise(
    Effect.gen(function* () {
      const runtime = yield* Runtime
      yield* runtime.load(modelSpec)
      return yield* Effect.flip(runtime.complete(ask(modelSpec, "x".repeat(300)), 64))
    }).pipe(Effect.provide(layer)),
  )
  expect(failure).toMatchObject({
    _tag: "RuntimeError",
    message: "the runtime refused the request with HTTP 400: exceed_context_size_error",
  })
})

const STAND_IN = fileURLToPath(new URL("../src/testing/llama-server.mjs", import.meta.url))

it("escalates from SIGTERM to SIGKILL when the scope closes (SPEC §5.6)", async () => {
  vi.stubEnv("STAND_IN_IGNORE_SIGTERM", "1")
  const scope = await Effect.runPromise(Scope.make())
  const server = await Effect.runPromise(
    startServer(STAND_IN, (port) => ["--port", String(port)], tmpdir(), 300).pipe(
      Scope.provide(scope),
    ),
  )
  // It listens only after it has set its SIGTERM handler.
  await expect
    .poll(() => fetch(`http://127.0.0.1:${server.port}/health`).then((r) => r.ok), {
      timeout: 20_000,
    })
    .toBe(true)
  expect(running(server.pid)).toBe(true)
  const at = performance.now()
  await Effect.runPromise(Scope.close(scope, Exit.void))
  expect(performance.now() - at).toBeGreaterThan(250)
  expect(running(server.pid)).toBe(false)
})

it.each(["SIGKILL", "SIGABRT"] as const)(
  "stops the runtime when the daemon dies of %s (SPEC §5.6 watchdog)",
  async (signal) => {
    const daemon = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { Effect } from "effect"
         import { startServer } from ${JSON.stringify(new URL("../src/supervisor.ts", import.meta.url).href)}
         Effect.runFork(Effect.scoped(Effect.gen(function* () {
           const server = yield* startServer(${JSON.stringify(STAND_IN)}, (port) => ["--port", String(port)], "/", 500)
           process.stdout.write(String(server.pid))
           yield* Effect.sleep(60_000)
         })))`,
      ],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["ignore", "pipe", "inherit"] },
    )
    const pid = await new Promise<number>((resolve) =>
      daemon.stdout.once("data", (d: Buffer) => resolve(Number(d.toString()))),
    )
    expect(running(pid)).toBe(true)
    daemon.kill(signal)
    await until(() => !running(pid))
  },
)

it("frees the worker home when its daemon is killed (SPEC §5.6)", async () => {
  const home = temp()
  const daemon = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { Effect } from "effect"
       import { lockHome } from ${JSON.stringify(new URL("../src/lock.ts", import.meta.url).href)}
       Effect.runFork(Effect.scoped(Effect.gen(function* () {
         yield* lockHome(${JSON.stringify(home)})
         process.stdout.write("held")
         yield* Effect.sleep(60_000)
       })))`,
    ],
    { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["ignore", "pipe", "inherit"] },
  )
  await new Promise((resolve) => daemon.stdout.once("data", resolve))
  const lock = Effect.scoped(lockHome(home))
  await expect(Effect.runPromise(lock)).rejects.toThrow(/another worker/)
  const gone = new Promise((resolve) => daemon.once("exit", resolve))
  daemon.kill("SIGKILL")
  await gone
  await Effect.runPromise(lock)
})

it("digests a build with its symlinks, and refuses one that points outside (SPEC §4.5)", async () => {
  const dir = temp()
  mkdirSync(join(dir, "bin"))
  writeFileSync(join(dir, "bin", "server"), "one")
  writeFileSync(join(dir, "lib.1"), "two")
  symlinkSync("lib.1", join(dir, "lib"))
  const sha = (s: string) => digestBytes(Buffer.from(s))
  expect(await buildDigest(dir)).toBe(
    digestOf([
      { path: "bin/server", sha256: sha("one") },
      { path: "lib", sha256: sha("two") },
      { path: "lib.1", sha256: sha("two") },
    ]),
  )
  const outside = join(temp(), "elsewhere")
  writeFileSync(outside, "three")
  symlinkSync(outside, join(dir, "escape"))
  await expect(buildDigest(dir)).rejects.toThrow(/escape points outside/)
})

it("reads a GGUF header without a runtime, and refuses a cut one", () => {
  const path = join(temp(), "m.gguf")
  writeFileSync(path, standInGguf())
  expect(readGgufHeader(path)).toEqual({
    chatTemplateDigest: digestBytes(Buffer.from(STAND_IN_TEMPLATE)),
    metadata: { "general.architecture": "stand-in", "stand-in.context_length": 4096 },
  })
  writeFileSync(path, readFileSync(path).subarray(0, 100))
  expect(() => readGgufHeader(path)).toThrow(/cut short/)
})

it("reads the GPUs from llama-server's device list", () => {
  const list = (line: string) => listedDevices(`Available devices:\n${line}\n`)
  expect(list("  MTL0: Example Chip (49152 MiB, 49151 MiB free)")).toEqual([
    { backend: "metal", name: "Example Chip" },
  ])
  expect(
    list(
      "  CUDA0: NVIDIA A (24000 MiB, 23000 MiB free)\n  CUDA1: NVIDIA A (24000 MiB, 1 MiB free)",
    ),
  ).toEqual([
    { backend: "cuda", name: "NVIDIA A" },
    { backend: "cuda", name: "NVIDIA A" },
  ])
  expect(list("  Vulkan0: llvmpipe (LLVM 20) (1024 MiB, 1024 MiB free)")).toEqual([])
  expect(list("  (none)")).toEqual([])
})
