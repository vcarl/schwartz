/** Worker CLI (SPEC §9.3); see `USAGE`. JSON on stdout, logs on stderr. */
import { statSync } from "node:fs"
import { resolve } from "node:path"
import { NodeRuntime } from "@effect/platform-node"
import {
  addModelSpec,
  addWeights,
  buildDigest,
  enrollmentRequest,
  fakeRuntimeLayer,
  hashFile,
  llamacppRuntimeLayer,
  loadMachine,
  maxBodySize,
  Runtime,
  readGgufHeader,
  runForever,
  runOnce,
} from "@schwartz/worker-core"
import { Cause, Effect, Exit, Layer, Logger } from "effect"
import { FetchHttpClient } from "effect/http"

const env = (name: string): string => {
  const value = process.env[name]
  if (value === undefined || value === "") throw new Error(`${name} is not set`)
  return value
}
const number = (name: string, fallback: number): number => Number(process.env[name] ?? fallback)

const USAGE =
  "usage: worker init | run [--once] | weights add <file> | model add <modelspec.json> | inspect <file.gguf | runtime directory>"

/** Absolute, because the runtime starts in its own build directory. */
const path = (name: string) => resolve(env(name))

const args = process.argv.slice(2)
const command = args.join(" ")
const out = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`)

/** `RUNTIME=fake` (the default) or `llamacpp`. */
const runtime = Layer.unwrap(
  Effect.sync(() => {
    const name = process.env["RUNTIME"] || "fake"
    if (name === "fake") return fakeRuntimeLayer({ delayMs: number("FAKE_RUNTIME_DELAY_MS", 0) })
    if (name === "llamacpp")
      return llamacppRuntimeLayer({
        home: path("WORKER_HOME"),
        runtimeDir: path("RUNTIME_DIR"),
        server: process.env["LLAMA_SERVER"] || "llama-server",
      })
    throw new Error("RUNTIME must be fake or llamacpp")
  }),
)

/** Commands on files. They need no runtime, and the last one no WORKER_HOME either. */
const onFiles = async (): Promise<unknown> => {
  const [noun, verb, file] = args
  if (noun === "weights" && verb === "add" && file !== undefined && args.length === 3)
    return { weightsDigest: await addWeights(path("WORKER_HOME"), file) }
  if (noun === "model" && verb === "add" && file !== undefined && args.length === 3)
    return { modelSpecDigest: await addModelSpec(path("WORKER_HOME"), file) }
  if (noun === "inspect" && verb !== undefined && args.length === 2)
    return statSync(verb).isDirectory()
      ? { runtimeBuild: await buildDigest(verb) }
      : { ...readGgufHeader(verb), weightsDigest: await hashFile(verb) }
  throw new Error(USAGE)
}

const withRuntime = Effect.gen(function* () {
  const rt = yield* Runtime
  const machine = loadMachine(
    path("WORKER_HOME"),
    env("COORDINATOR_PUBLIC_KEY"),
    command === "init",
    rt.ref.backend,
  )
  if (command === "init") return out(enrollmentRequest(machine, rt.workerBuild))
  const config = {
    machine,
    home: path("WORKER_HOME"),
    coordinatorUrl: env("COORDINATOR_URL"),
    coordinatorPublicKey: env("COORDINATOR_PUBLIC_KEY"),
    pollSeconds: number("POLL_SECONDS", 30),
    crashAfter: number("CRASH_AFTER", 0),
  }
  if (command === "run --once") return out((yield* runOnce(config)) ?? { outcome: "none" })
  return yield* runForever(config)
}).pipe(Effect.provide(runtime), Effect.provide(FetchHttpClient.layer), maxBodySize)

const program = (
  ["init", "run", "run --once"].includes(command)
    ? withRuntime
    : Effect.promise(onFiles).pipe(Effect.map(out))
).pipe(Effect.provideService(Logger.LogToStderr, true))

// SIGTERM interrupts the program, which releases a held ticket first; that is a clean exit.
NodeRuntime.runMain(program, {
  teardown: (exit, onExit) =>
    onExit(
      Exit.isSuccess(exit) || (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) ? 0 : 1,
    ),
})
