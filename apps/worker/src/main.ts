/** Worker CLI (SPEC §9.3); see `USAGE`. JSON on stdout, logs on stderr. */
import { statSync } from "node:fs"
import { resolve } from "node:path"
import { NodeRuntime } from "@effect/platform-node"
import {
  addModelSpec,
  addWeights,
  buildDigest,
  doctor,
  enroll,
  enrollmentRequest,
  fakeRuntimeLayer,
  formatReport,
  HardwareChanged,
  hashFile,
  llamacppRuntimeLayer,
  loadMachine,
  maxBodySize,
  type NodeAddress,
  parsePairing,
  Runtime,
  readGgufHeader,
  readNode,
  retireKey,
  runForever,
  runOnce,
  saveNode,
} from "@schwartz/worker-core"
import { Cause, Effect, Exit, Layer, Logger } from "effect"
import { FetchHttpClient } from "effect/http"

const env = (name: string): string => {
  const value = process.env[name]
  if (value === undefined || value === "") throw new Error(`${name} is not set`)
  return value
}
const number = (name: string, fallback: number): number => Number(process.env[name] ?? fallback)

const USAGE = `usage: schwartz-worker <command>
  enroll --coordinator=... --coordinator-key=... --token=...   the command the console shows
  doctor                                                       check everything a job needs
  run [--once]                                                 work until stopped
  init                                                         print a request the owner enrolls by hand
  weights add <file> | model add <modelspec.json>              use files already on this machine
  inspect <file.gguf | runtime directory>                      print digests for a model spec`

/** Absolute, because the runtime starts in its own build directory. */
const path = (name: string) => resolve(env(name))

const args = process.argv.slice(2)
const command = args[0] === "enroll" ? "enroll" : args.join(" ")
/** For the person at the terminal; stdout is JSON. */
const say = (text: string) => void process.stderr.write(`${text}\n`)
const out = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`)

/** `RUNTIME=fake` (the default), which is null here, or `llamacpp`. */
const runtimeFiles = () => {
  const name = process.env["RUNTIME"] || "fake"
  if (name === "fake") return null
  if (name === "llamacpp")
    return { dir: path("RUNTIME_DIR"), server: process.env["LLAMA_SERVER"] || "llama-server" }
  throw new Error("RUNTIME must be fake or llamacpp")
}
const runtime = Layer.unwrap(
  Effect.sync(() => {
    const files = runtimeFiles()
    return files === null
      ? fakeRuntimeLayer({ delayMs: number("FAKE_RUNTIME_DELAY_MS", 0) })
      : llamacppRuntimeLayer({
          home: path("WORKER_HOME"),
          runtimeDir: files.dir,
          server: files.server,
        })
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

const savedNode = (): NodeAddress => {
  const node = readNode(path("WORKER_HOME"))
  if (node === null)
    throw new Error(
      "this machine has not joined a node; press Add machine in the console and run the command it shows",
    )
  return node
}

/** Prints the report. False if anything would keep this machine from working. */
const examine = (node: NodeAddress | null, joining: boolean) =>
  doctor({ home: path("WORKER_HOME"), runtime: runtimeFiles(), node, joining }).pipe(
    Effect.map((checks) => {
      say(formatReport(checks))
      return { checks, passed: checks.every((c) => c.status !== "failure") }
    }),
  )

const doctorHere = Effect.gen(function* () {
  const { checks, passed } = yield* examine(readNode(path("WORKER_HOME")), false)
  if (!passed) process.exitCode = 1
  return out({ passed, checks })
})

/** Doctor runs first (SPEC §5.6), so that a machine that cannot work does not use up its token. */
const enrollHere = Effect.gen(function* () {
  const pairing = parsePairing(args.slice(1))
  if (pairing === null)
    throw new Error("the command is incomplete; copy all of it from the console's Add machine page")
  if (!(yield* examine(pairing, true)).passed)
    throw new Error(
      "\nThis machine cannot join yet. Fix the failures above, then run the same command again: the token has not been used, and is good for 10 minutes from when the console showed it.",
    )
  yield* joinNode(pairing).pipe(Effect.provide(runtime))
})

const joinNode = Effect.fnUntraced(function* (pairing: NodeAddress & { readonly token: string }) {
  const home = path("WORKER_HOME")
  const { ref, workerBuild } = yield* Runtime
  const load = () => loadMachine(home, pairing.coordinatorPublicKey, true, ref.backend)
  const attempt = (machine: ReturnType<typeof load>) =>
    enroll({ ...pairing, machine, workerBuild, pollMs: 3_000, say })
  const machine = yield* Effect.sync(() => {
    try {
      return load()
    } catch (e) {
      if (!(e instanceof HardwareChanged)) throw e
      say("The hardware changed since this machine was enrolled, so it joins as a new machine.")
      retireKey(home)
      return load()
    }
  })
  let result = yield* attempt(machine)
  if (result.outcome === "failed" && result.reason === "revoked-key") {
    say("This machine's old key was revoked, so it joins as a new machine.")
    retireKey(home)
    result = yield* attempt(load())
  }
  if (result.outcome === "enrolled") {
    const { coordinatorUrl, coordinatorPublicKey } = pairing
    saveNode(home, { coordinatorUrl, coordinatorPublicKey })
    say(`\nThis machine is enrolled as worker ${result.workerId}.`)
  } else {
    say(`\n${result.advice}`)
    process.exitCode = 1
  }
  return out(result)
})

const withRuntime = Effect.gen(function* () {
  const node = savedNode()
  const rt = yield* Runtime
  const home = path("WORKER_HOME")
  const machine = loadMachine(home, node.coordinatorPublicKey, command === "init", rt.ref.backend)
  if (command === "init") return out(enrollmentRequest(machine, rt.workerBuild))
  const config = {
    ...node,
    machine,
    home,
    pollSeconds: number("POLL_SECONDS", 30),
    crashAfter: number("CRASH_AFTER", 0),
  }
  if (command === "run --once") return out((yield* runOnce(config)) ?? { outcome: "none" })
  return yield* runForever(config)
}).pipe(Effect.provide(runtime))

const program = Effect.suspend(() => {
  if (command === "enroll") return enrollHere
  if (command === "doctor") return doctorHere
  if (["init", "run", "run --once"].includes(command)) return withRuntime
  return Effect.promise(onFiles).pipe(Effect.map(out))
}).pipe(
  Effect.provide(FetchHttpClient.layer),
  maxBodySize,
  // What we throw on purpose is a sentence for the operator; anything else keeps its stack.
  Effect.catchDefect((e) => {
    if (!(e instanceof Error) || e.constructor !== Error) return Effect.die(e)
    say(e.message)
    process.exitCode = 1
    return Effect.void
  }),
  Effect.provideService(Logger.LogToStderr, true),
)

// SIGTERM interrupts the program, which releases a held ticket first; that is a clean exit.
NodeRuntime.runMain(program, {
  teardown: (exit, onExit) =>
    onExit(
      Exit.isSuccess(exit) || (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
        ? Number(process.exitCode ?? 0)
        : 1,
    ),
})
