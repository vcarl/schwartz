/** Worker CLI (SPEC §9.3): `init`, `run`, `run --once`. JSON on stdout, logs on stderr. */
import { NodeRuntime } from "@effect/platform-node"
import {
  enrollmentRequest,
  fakeRuntimeLayer,
  loadMachine,
  maxBodySize,
  Runtime,
  runForever,
  runOnce,
} from "@schwartz/worker-core"
import { Cause, Effect, Exit, Logger } from "effect"
import { FetchHttpClient } from "effect/http"

const env = (name: string): string => {
  const value = process.env[name]
  if (value === undefined || value === "") throw new Error(`${name} is not set`)
  return value
}
const number = (name: string, fallback: number): number => Number(process.env[name] ?? fallback)

const [command, flag] = process.argv.slice(2)
const machine = (create: boolean) =>
  loadMachine(env("WORKER_HOME"), env("COORDINATOR_PUBLIC_KEY"), create)
const out = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`)

const runtime = fakeRuntimeLayer({
  delayMs: number("FAKE_RUNTIME_DELAY_MS", 0),
  abortAfter: number("FAKE_RUNTIME_ABORT_AFTER", 0),
})

const program = Effect.gen(function* () {
  if (command === "init") {
    const rt = yield* Runtime
    return out(enrollmentRequest(machine(true), rt.workerBuild))
  }
  if (command !== "run" || (flag !== undefined && flag !== "--once"))
    throw new Error("usage: worker init | worker run [--once]")
  const config = {
    machine: machine(false),
    coordinatorUrl: env("COORDINATOR_URL"),
    coordinatorPublicKey: env("COORDINATOR_PUBLIC_KEY"),
    pollSeconds: number("POLL_SECONDS", 30),
  }
  if (flag === "--once") return out((yield* runOnce(config)) ?? { outcome: "none" })
  return yield* runForever(config)
}).pipe(
  Effect.provide(runtime),
  Effect.provide(FetchHttpClient.layer),
  maxBodySize,
  Effect.provideService(Logger.LogToStderr, true),
)

// SIGTERM interrupts the program, which releases a held ticket first; that is a clean exit.
NodeRuntime.runMain(program, {
  teardown: (exit, onExit) =>
    onExit(
      Exit.isSuccess(exit) || (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) ? 0 : 1,
    ),
})
