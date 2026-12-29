/** The llama.cpp runtime: one supervised `llama-server`, kept warm between jobs (SPEC §5.6). */
import { execFile } from "node:child_process"
import { readFileSync, realpathSync } from "node:fs"
import { request as httpRequest, type IncomingMessage } from "node:http"
import { join, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { digestOf, type ModelSpec, type RuntimeRef } from "@schwartz/contracts"
import { Effect, Exit, Layer, Schedule, Schema, Scope } from "effect"
import { answerBytesLimit, BadAnswer, errorType, parseCompletion } from "./completion.ts"
import { templateDigest } from "./gguf.ts"
import { type Completion, Runtime, RuntimeError, RuntimeGone } from "./runtime.ts"
import { cleanEnv, type Server, startServer } from "./supervisor.ts"
import {
  buildDigest,
  fileStamp,
  hashFile,
  heldModelSpecs,
  modelSpecPath,
  presentWeights,
  weightsPath,
} from "./weights.ts"

export interface LlamacppOptions {
  readonly home: string
  /** The build: everything `llama-server` loads from it is under its digest (SPEC §4.5). */
  readonly runtimeDir: string
  /** Path of the server inside `runtimeDir`. */
  readonly server: string
  /** How long a stopping server gets between SIGTERM and SIGKILL. */
  readonly graceMs?: number
}

const FAMILY = "llamacpp"
const BOOT_MS = 300_000
const PROBE_MS = 120_000
/** Past this the server hangs: ten minutes for a long prompt on a CPU, then two tokens a second. */
const answerMs = (maxTokens: number) => 600_000 + maxTokens * 500
/** Failures in a row, on one execution, that release the ticket (SPEC §5.6). */
const MAX_FAILURES = 3
const REPLY_BYTES = 4 * 1024 * 1024
const PROBE_TEXT = "PROBE_TEMPLATE_CHECK_XYZZY"

/**
 * Flags that shape what runs are fixed, so that a changed default in a later build cannot change
 * a model spec's meaning. `--jinja` renders the model's own template; `--reasoning-format auto`
 * splits reasoning from the answer; `--parallel 1` gives the one slot the whole context.
 */
const flags = (weights: string, contextSize: number, port: number) => [
  "-m",
  weights,
  "--host",
  "127.0.0.1",
  "--port",
  String(port),
  "--cache-type-k",
  "q8_0",
  "--cache-type-v",
  "q8_0",
  "--reasoning-format",
  "auto",
  "--jinja",
  "-lv",
  "4",
  "--parallel",
  "1",
  "-c",
  String(contextSize),
]

const run = promisify(execFile)

/** ggml's device names in `--list-devices` (`  CUDA0: NVIDIA GB10 (1 MiB, 1 MiB free)`). */
const BACKENDS: Readonly<Record<string, string>> = {
  CUDA: "cuda",
  ROCm: "rocm",
  Vulkan: "vulkan",
  MTL: "metal",
  Metal: "metal",
  SYCL: "sycl",
}

/** The GPUs in `--list-devices`. Mesa's llvmpipe is a CPU rasterizer. */
export const listedDevices = (
  list: string,
): ReadonlyArray<{ readonly backend: string; readonly name: string }> =>
  list.split("\n").flatMap((line) => {
    const [, device = "", name = ""] =
      /^\s+([A-Za-z]+?)\d*: (.*) \(\d+ MiB, \d+ MiB free\)/.exec(line) ?? []
    const backend = BACKENDS[device]
    return backend === undefined || /llvmpipe|lavapipe/i.test(name) ? [] : [{ backend, name }]
  })

/** One request to the local server. No client timeout: a long prompt answers after minutes. */
const send = (
  port: number,
  path: string,
  body: Uint8Array | undefined,
  signal: AbortSignal,
): Promise<IncomingMessage> =>
  new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: body === undefined ? "GET" : "POST",
        agent: false,
        signal,
        headers:
          body === undefined
            ? {}
            : { "content-type": "application/json", "content-length": body.length },
      },
      resolve,
    )
    req.on("error", reject)
    req.end(body)
  })

const readJson = async (response: IncomingMessage, maxBytes = REPLY_BYTES): Promise<unknown> => {
  const chunks: Array<Buffer> = []
  let size = 0
  for await (const chunk of response as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > maxBytes) throw new BadAnswer("the reply is over the limit")
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

const bytesOf = (value: unknown) => Buffer.from(JSON.stringify(value))

/** A JSON reply with status 200, or a failure that names the path and nothing from the reply. */
const ask = <S extends Schema.ConstraintDecoder<unknown>>(
  port: number,
  path: string,
  schema: S,
  body?: unknown,
) =>
  Effect.tryPromise({
    try: async (signal): Promise<unknown> => {
      const response = await send(
        port,
        path,
        body === undefined ? undefined : bytesOf(body),
        signal,
      )
      if (response.statusCode !== 200) {
        response.destroy()
        throw new Error("not 200")
      }
      return readJson(response)
    },
    catch: () => undefined,
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(schema)),
    Effect.mapError(
      () => new RuntimeError({ message: `the runtime gave no usable answer to ${path.slice(1)}` }),
    ),
  )

const Props = Schema.Struct({
  chat_template: Schema.String,
  default_generation_settings: Schema.Struct({ n_ctx: Schema.Finite }),
})
const Rendered = Schema.Struct({ prompt: Schema.String })

const healthy = (port: number) =>
  Effect.retry(ask(port, "/health", Schema.Unknown), Schedule.spaced(250))

const within = (ms: number, message: string) =>
  Effect.timeoutOrElse({
    duration: ms,
    orElse: () => Effect.fail(new RuntimeError({ message })),
  })

/**
 * SPEC §5.6 template check: the template the server really uses renders a message. Conservative on
 * purpose: Gemma and Mistral fold the system message into the first turn, so only the user's text
 * must survive.
 */
const checkTemplate = Effect.fnUntraced(function* (port: number, contextSize: number) {
  const props = yield* ask(port, "/props", Props)
  if (props.chat_template.trim() === "")
    return yield* new RuntimeError({ message: "the runtime has no chat template" })
  // llama-server lowers the context to what the model was trained for, with only a warning.
  if (props.default_generation_settings.n_ctx < contextSize)
    return yield* new RuntimeError({ message: "the runtime's context is smaller than the spec's" })
  const { prompt } = yield* ask(port, "/apply-template", Rendered, {
    messages: [
      { role: "system", content: "You are a helpful assistant." },
      { role: "user", content: PROBE_TEXT },
    ],
  })
  if (!prompt.includes(PROBE_TEXT))
    return yield* new RuntimeError({ message: "the chat template drops the user's message" })
  if (prompt.includes("{{") || prompt.includes("{%"))
    return yield* new RuntimeError({ message: "the chat template was not rendered" })
  return templateDigest(Buffer.from(props.chat_template))
})

/**
 * No worker image exists to take a digest of yet (SPEC §5.5), so the worker build is the manifest
 * digest of the source that runs.
 */
const workerSourceDigest = () =>
  buildDigest(fileURLToPath(new URL("../../../", import.meta.url)), [
    "apps/worker/src",
    "packages/contracts/src",
    "packages/worker-core/src",
  ])

/** Hashes a build and starts it twice, without a model, to learn its version and its devices. */
export const describeRuntime = async (runtimeDir: string, server: string) => {
  const root = realpathSync(runtimeDir)
  const command = join(root, server)
  if (!realpathSync(command).startsWith(root + sep))
    throw new Error("LLAMA_SERVER must be inside RUNTIME_DIR")
  const artifactDigest = await buildDigest(root)
  // As the server will run: some builds find their backends from the working directory.
  const as = { cwd: root, env: cleanEnv() }
  const version = await run(command, ["--version"], as)
  const { stdout } = await run(command, ["--list-devices"], as)
  const devices = listedDevices(stdout)
  const ref: RuntimeRef = {
    family: FAMILY,
    version: (/^version: (.+)$/m.exec(version.stdout + version.stderr)?.[1] ?? "unknown")
      .trim()
      .slice(0, 64),
    backend: devices[0]?.backend ?? "cpu",
    artifactDigest,
  }
  return { root, command, ref, devices: devices.map((d) => d.name) }
}

/** The most memory a process has held, in bytes, or null. Linux keeps the peak itself. */
const residentBytes = (pid: number) =>
  Effect.promise(async () => {
    try {
      const kib =
        process.platform === "linux"
          ? /^VmHWM:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]
          : (await run("ps", ["-o", "rss=", "-p", String(pid)])).stdout.trim()
      return Number(kib) * 1024 || null
    } catch {
      return null
    }
  })

interface Loaded {
  readonly weightsDigests: ReadonlyArray<string>
  readonly chatTemplateDigest: string
  /** Each weights file as it was when hashed. */
  readonly weights: ReadonlyArray<{ readonly path: string; readonly stamp: string }>
}

/** How long a spec is not advertised after this many failures to load in a row (SPEC §5.6). */
export const withdrawalMs = (failures: number): number =>
  Math.min(10 * 60_000 * 2 ** (failures - 1), 24 * 60 * 60_000)

export const llamacppRuntimeLayer = (options: LlamacppOptions): Layer.Layer<Runtime> =>
  Layer.effect(Runtime)(
    Effect.gen(function* () {
      const layerScope = yield* Scope.Scope
      const { root, command, ref } = yield* Effect.promise(() =>
        describeRuntime(options.runtimeDir, options.server),
      )
      const workerBuild = yield* Effect.promise(workerSourceDigest)
      /** The spec of the last `load`, for a restart. */
      let wanted: ModelSpec | undefined
      let current:
        | {
            readonly specDigest: string
            readonly server: Server
            readonly scope: Scope.Closeable
            readonly loaded: Loaded
          }
        | undefined
      let peak: number | null = null
      /** The weights changed under a server that has since stopped. */
      let changed = false
      /** Specs whose last load failed (SPEC §5.6). */
      const withdrawn = new Map<
        string,
        {
          readonly failures: number
          readonly until: number
          /** New files are worth a try at once. */
          readonly sameFiles: () => boolean
        }
      >()
      const isWithdrawn = (specDigest: string) => {
        const w = withdrawn.get(specDigest)
        return w !== undefined && Date.now() < w.until && w.sameFiles()
      }
      const withdraw = (specDigest: string, sameFiles: () => boolean, e: RuntimeError) =>
        Effect.suspend(() => {
          const failures = (withdrawn.get(specDigest)?.failures ?? 0) + 1
          const until = e.mismatch ? Number.POSITIVE_INFINITY : Date.now() + withdrawalMs(failures)
          withdrawn.set(specDigest, { failures, until, sameFiles })
          const back = e.mismatch
            ? "when its files change or the worker restarts"
            : `at ${new Date(until).toISOString()}`
          return Effect.logWarning(
            `model spec ${specDigest} withdrawn: ${e.message}; advertised again ${back}`,
          )
        })

      const intact = ({ weights }: Pick<Loaded, "weights">) =>
        weights.every(({ path, stamp }) => fileStamp(path) === stamp)
      const weightsUnchanged = () => !changed && (current === undefined || intact(current.loaded))
      /** Whether the spec and its weights are still as they were at this call. */
      const filesOf = (spec: ModelSpec, specDigest: string) => {
        const files = [
          modelSpecPath(options.home, specDigest),
          ...spec.weightsDigests.map((digest) => weightsPath(options.home, digest)),
        ]
        const stamps = () => files.map(fileStamp).join()
        const then = stamps()
        return () => stamps() === then
      }

      const stop = Effect.suspend(() => {
        const scope = current?.scope
        if (current !== undefined && !intact(current.loaded)) changed = true
        current = undefined
        return scope === undefined ? Effect.void : Scope.close(scope, Exit.void)
      })

      const boot = Effect.fnUntraced(function* (spec: ModelSpec, scope: Scope.Scope) {
        const failed = (message: string) => new RuntimeError({ message })
        const mismatch = (message: string) => new RuntimeError({ message, mismatch: true })
        // SPEC §4.5: hashed from the files about to be launched.
        const build = yield* Effect.tryPromise({
          try: () => buildDigest(root),
          catch: () => failed("the runtime build cannot be read"),
        })
        if (build !== ref.artifactDigest)
          return yield* mismatch("the runtime build changed on disk; restart the worker")
        const weights: Array<Loaded["weights"][number]> = []
        const weightsDigests: Array<string> = []
        for (const wantedDigest of spec.weightsDigests) {
          const path = weightsPath(options.home, wantedDigest)
          weights.push({ path, stamp: fileStamp(path) })
          const digest = yield* Effect.tryPromise({
            try: (signal) => hashFile(path, signal),
            catch: () => failed("the weights cannot be read"),
          })
          if (digest !== wantedDigest)
            return yield* mismatch("the weights do not match their digest")
          weightsDigests.push(digest)
        }
        const model = yield* Effect.try({
          try: () =>
            presentWeights(
              options.home,
              digestOf(spec),
              weights.map((w) => w.path),
            ),
          catch: () => mismatch("the weights are not one complete set of GGUF files"),
        })

        const server = yield* startServer(
          command,
          (port) => flags(model, spec.contextSize, port),
          root,
          options.graceMs ?? 10_000,
        ).pipe(Scope.provide(scope))
        const ready = Effect.gen(function* () {
          yield* healthy(server.port).pipe(within(BOOT_MS, "the runtime did not become healthy"))
          if (!intact({ weights }))
            return yield* failed("the weights changed while they were loaded")
          const chatTemplateDigest = yield* checkTemplate(server.port, spec.contextSize).pipe(
            within(PROBE_MS, "the template check did not finish"),
          )
          if (chatTemplateDigest !== spec.chatTemplateDigest)
            return yield* mismatch("the chat template is not the spec's")
          yield* ask(server.port, "/v1/chat/completions", Schema.Unknown, {
            model: spec.name,
            messages: [{ role: "user", content: "hi" }],
            max_tokens: 1,
            temperature: 0,
            stream: false,
          }).pipe(within(PROBE_MS, "the load probe did not finish"))
          return chatTemplateDigest
        })
        const chatTemplateDigest = yield* Effect.raceFirst(ready, server.exited).pipe(
          Effect.tapError((e) => Effect.logWarning(`${e.message}\n${server.logTail()}`)),
        )
        peak = yield* residentBytes(server.pid)
        return {
          server,
          loaded: {
            weightsDigests,
            chatTemplateDigest,
            weights,
          },
        }
      })

      const start = Effect.fnUntraced(function* (spec: ModelSpec) {
        const specDigest = digestOf(spec)
        if (current?.specDigest === specDigest && current.server.alive() && intact(current.loaded))
          return current
        yield* stop
        const sameFiles = filesOf(spec, specDigest)
        const scope = yield* Scope.fork(layerScope)
        const booted = yield* boot(spec, scope).pipe(
          Effect.tapError((e) => withdraw(specDigest, sameFiles, e)),
          Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, exit))),
        )
        withdrawn.delete(specDigest)
        current = { specDigest, scope, ...booted }
        return current
      })

      /** A `RuntimeError` is the runtime's refusal of this request; a string is its own failure. */
      const answer = (server: Server, request: Uint8Array, maxTokens: number) => {
        const late = AbortSignal.timeout(answerMs(maxTokens))
        return Effect.tryPromise({
          try: async (interrupted) => {
            const started = performance.now()
            const response = await send(
              server.port,
              "/v1/chat/completions",
              request,
              AbortSignal.any([interrupted, late]),
            )
            const status = response.statusCode ?? 0
            if (status !== 200) {
              const Failure = Schema.Struct({ error: Schema.Struct({ type: Schema.String }) })
              const reply = await readJson(response).catch(() => null)
              const what = `HTTP ${status}: ${errorType(Schema.is(Failure)(reply) ? reply.error.type : null)}`
              throw status >= 400 && status < 500
                ? new RuntimeError({ message: `the runtime refused the request with ${what}` })
                : new BadAnswer(`the runtime answered with ${what}`)
            }
            const reply = await readJson(response, answerBytesLimit(maxTokens))
            return parseCompletion(reply, performance.now() - started)
          },
          catch: (e): RuntimeError | string => {
            if (e instanceof RuntimeError) return e
            if (e instanceof BadAnswer) return e.message
            return late.aborted
              ? "the runtime did not answer in time"
              : "the runtime crashed or dropped the request"
          },
        })
      }

      /** Runs a request, again after a restart each time the runtime fails at it. */
      const attempt = (
        spec: ModelSpec,
        request: Uint8Array,
        maxTokens: number,
        failures: number,
      ): Effect.Effect<Completion, RuntimeError | RuntimeGone> =>
        Effect.gen(function* () {
          if (!weightsUnchanged())
            return yield* new RuntimeGone({ message: "the weights changed while the ticket ran" })
          const { server } = yield* start(spec).pipe(
            Effect.mapError((e) => new RuntimeGone({ message: e.message })),
          )
          const result = yield* Effect.result(answer(server, request, maxTokens))
          if (result._tag === "Failure") {
            const failure = result.failure
            if (failure instanceof RuntimeError) return yield* failure
            yield* Effect.logWarning(`${failure} (failure ${failures + 1})`).pipe(
              Effect.annotateLogs({ tail: server.logTail() }),
            )
            yield* stop
            if (failures + 1 >= MAX_FAILURES)
              return yield* new RuntimeGone({
                message: `failed ${MAX_FAILURES} times in a row: ${failure}`,
              })
            return yield* attempt(spec, request, maxTokens, failures + 1)
          }
          const completion = result.success
          const missing = (completion.usage.completionTokens ?? 0) - completion.tokens.ids.length
          if (missing > 0)
            yield* Effect.logWarning(`the runtime reported no logprobs for ${missing} tokens`)
          const resident = yield* residentBytes(server.pid)
          peak = Math.max(peak ?? 0, resident ?? 0) || null
          return { ...completion, peakMemoryBytes: peak }
        })

      return {
        ref,
        workerBuild,
        modelSpecs: () =>
          heldModelSpecs(options.home, FAMILY).filter((digest) => !isWithdrawn(digest)),
        load: (spec) =>
          Effect.suspend(() => {
            wanted = spec
            return start(spec)
          }).pipe(
            Effect.map((s) => {
              changed = false
              return s.loaded
            }),
          ),
        weightsUnchanged,
        complete: (request, maxTokens) =>
          Effect.suspend(() =>
            wanted === undefined
              ? Effect.fail(new RuntimeGone({ message: "nothing is loaded" }))
              : attempt(wanted, request, maxTokens, 0),
          ),
      }
    }),
  )
