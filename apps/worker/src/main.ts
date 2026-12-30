/** Worker CLI (SPEC §9.3); see `USAGE`. JSON on stdout, logs on stderr. */
import { statSync } from "node:fs"
import { basename, resolve } from "node:path"
import { NodeRuntime } from "@effect/platform-node"
import { keyIdOf, PublicKey, releaseKeyWordsOf } from "@schwartz/contracts"
import {
  addModelSpec,
  addWeights,
  askForUpdate,
  askRestart,
  buildDigest,
  describeOffer,
  doctor,
  dropModelSpec,
  enroll,
  enrollmentRequest,
  fakeRuntimeLayer,
  fetchBundle,
  forgetHome,
  formatReport,
  ggufSet,
  HardwareChanged,
  hashFile,
  knownModelSpecs,
  llamacppRuntimeLayer,
  loadMachine,
  lockHome,
  makeNetwork,
  maxBodySize,
  missingWeights,
  type NodeAddress,
  offeredModels,
  oldModelSpecs,
  parsePairing,
  pick,
  pullWeights,
  Runtime,
  readGgufHeader,
  readNode,
  requireReadable,
  restoreHome,
  retireKey,
  runForever,
  runOnce,
  saveHome,
  saveModelSpec,
  saveNode,
  sizeOf,
  updateSettings,
} from "@schwartz/worker-core"
import { Cause, Effect, Exit, Layer, Logger, Schema } from "effect"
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
  model list                                                   the models this machine could run
  model choose <name or digest>...                             pick models; the worker downloads them
  model drop <name or digest>...                               forget models and delete their weights
  weights pull [<name or digest>...]                           download chosen models now
  weights add <file> | model add <modelspec.json>              use files already on this machine
  inspect <file.gguf | runtime directory>                      print digests for a model spec
  update [show | approve <id> | mode approve|automatic | trust <key>]
                                                               what the node offers, and what to do with it`

/** Absolute, because the runtime starts in its own build directory. */
const path = (name: string) => resolve(env(name))

const args = process.argv.slice(2)
const command = args[0] === "enroll" ? "enroll" : args.join(" ")
/** Everything this program connects to goes through here (SPEC §5.2). */
const network = makeNetwork({ allowHttp: process.env["ALLOW_HTTP"] === "1" })

/** For the person at the terminal; stdout is JSON. */
const say = (text: string) => void process.stderr.write(`${text}\n`)
const out = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`)

/** `RUNTIME=llamacpp`, or `fake`, which is null here. No default: the fake one makes answers up. */
const runtimeFiles = () => {
  const name = process.env["RUNTIME"]
  if (name === "fake") return null
  if (name === "llamacpp")
    return { dir: path("RUNTIME_DIR"), server: process.env["LLAMA_SERVER"] || "llama-server" }
  throw new Error(
    "RUNTIME must be llamacpp, which the installed schwartz-worker command sets, or fake for tests",
  )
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

/** What a model spec needs to know about a GGUF, or a set of them named by the first. */
const inspectWeights = async (first: string) => {
  const files = ggufSet(first)
  const weights: Array<{ digest: string; size: number; name: string }> = []
  files.forEach(requireReadable)
  for (const file of files)
    weights.push({
      digest: await hashFile(file),
      size: statSync(file).size,
      name: basename(file),
    })
  return {
    ...readGgufHeader(first),
    weightsDigest: weights[0]?.digest,
    weightsDigests: weights.map((w) => w.digest),
    weights,
  }
}

/** Commands on files. They need no runtime, and the last one no WORKER_HOME either. */
const onFiles = async (): Promise<unknown> => {
  const [noun, verb, file] = args
  if (noun === "weights" && verb === "add" && file !== undefined && args.length === 3) {
    const weightsDigests: Array<string> = []
    for (const each of ggufSet(file))
      weightsDigests.push(
        await addWeights(path("WORKER_HOME"), each, process.env["COPY_WEIGHTS"] === "1"),
      )
    return { weightsDigest: weightsDigests[0], weightsDigests }
  }
  if (noun === "model" && verb === "add" && file !== undefined && args.length === 3)
    return { modelSpecDigest: await addModelSpec(path("WORKER_HOME"), file) }
  if (noun === "inspect" && verb !== undefined && args.length === 2) {
    requireReadable(verb)
    return statSync(verb).isDirectory()
      ? { runtimeBuild: await buildDigest(verb) }
      : inspectWeights(verb)
  }
  throw new Error(USAGE)
}

const savedNode = (): NodeAddress => {
  const node = readNode(path("WORKER_HOME"))
  if (node === null)
    throw new Error(
      "this machine has not joined a node; press Add machine in the console and run the command it shows",
    )
  network.trust(node.coordinatorUrl)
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
  const node = readNode(path("WORKER_HOME"))
  if (node !== null) network.trust(node.coordinatorUrl)
  const { checks, passed } = yield* examine(node, false)
  if (!passed) process.exitCode = 1
  return out({ passed, checks })
})

/** Doctor runs first (SPEC §5.6), so that a machine that cannot work does not use up its token. */
const enrollHere = Effect.gen(function* () {
  const pairing = parsePairing(args.slice(1))
  if (pairing === null)
    throw new Error("the command is incomplete; copy all of it from the console's Add machine page")
  network.trust(pairing.coordinatorUrl)
  if (!(yield* examine(pairing, true)).passed)
    throw new Error(
      "\nThis machine cannot join yet. Fix the failures above, then run the same command again: the token has not been used, and is good for 10 minutes from when the console showed it.",
    )
  yield* joinNode(pairing).pipe(Effect.provide(runtime))
})

const words = (releaseKey: string) => {
  const all = releaseKeyWordsOf(keyIdOf(releaseKey))
  return `    ${all.slice(0, 6).join("  ")}\n    ${all.slice(6).join("  ")}`
}

const joinNode = Effect.fnUntraced(function* (
  pairing: NodeAddress & { readonly token: string; readonly releaseKey: string | null },
) {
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
    const { workerId, operatorHandle, already } = result
    say(
      already
        ? `\nThis machine was already enrolled, as worker ${workerId} of the account "${operatorHandle}". Its enrollment is as it was, and the new token was not used.\nIf that is not the account you meant, revoke the machine there first; then press Add machine in yours and run the new command.`
        : `\nThis machine is enrolled as worker ${workerId}. It belongs to the account "${operatorHandle}".`,
    )
    const pinned = updateSettings().releaseKey ?? pairing.releaseKey
    if (pinned !== null)
      say(
        `\nIt takes only updates signed with the release key that has these twelve words:\n\n${words(pinned)}\n\nAsk the node's owner for their words, by phone or message and not through the console. If they differ, stop the worker: the node may not be what it seems.`,
      )
  } else {
    say(`\n${result.advice}`)
    process.exitCode = 1
  }
  return out(result)
})

const gib = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GiB`

/** What was chosen, for picking by name. */
const chosen = (specs: ReadonlyMap<string, { readonly name: string }>) =>
  [...specs].map(([digest, { name }]) => ({ digest, name }))

/** `model list` and `model choose`: what the node offers this machine. */
const chooseModels = (wanted: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const node = savedNode()
    const home = path("WORKER_HOME")
    const { ref } = yield* Runtime
    const machine = loadMachine(home, node.coordinatorPublicKey, false, ref.backend)
    const { gpus, memoryBytes } = machine.hardwareProfile
    const memory = gpus.reduce((sum, gpu) => sum + gpu.memoryBytes, 0) || memoryBytes
    const offers = yield* offeredModels(machine, node.coordinatorUrl, ref.artifactDigest)
    const picked = wanted.map((w) => pick(offers, w))
    for (const offer of picked) {
      saveModelSpec(home, offer.modelSpec, offer.weightsSources)
      if (offer.downloadBytes > memory)
        say(
          `${offer.name} is ${gib(offer.downloadBytes)}, more than this machine's ${gib(memory)}: it will probably fail to load.`,
        )
    }
    const mine = new Set(knownModelSpecs(home).keys())
    const missing = missingWeights(home)
    const models = offers.map((offer) => ({
      digest: offer.digest,
      name: offer.name,
      size: sizeOf(offer),
      downloadBytes: offer.downloadBytes,
      withoutSource: offer.withoutSource,
      chosen: mine.has(offer.digest),
      onDisk: mine.has(offer.digest) && !offer.modelSpec.weightsDigests.some((w) => missing.has(w)),
    }))
    if (models.length === 0) say("The node has no model for this machine's runtime build.")
    for (const m of models)
      say(
        `${m.chosen ? "*" : " "} ${m.digest.slice(0, 12)}  ${m.size.padStart(9)}  ${m.name}${m.onDisk ? "  (on disk)" : ""}`,
      )
    const old = [...oldModelSpecs(home).values()].map((o) => o.name)
    if (old.length > 0)
      say(
        `\nChosen in an older format, so they get no work until you choose them again: ${old.join(", ")}. Their files stay, so nothing is downloaded again.`,
      )
    for (const offer of picked)
      if (offer.withoutSource > 0)
        say(
          `\n${offer.name} has ${sizeOf(offer)}: get what is missing from the node's owner and add it with \`schwartz-worker weights add <file>\`.`,
        )
    if (picked.some((offer) => offer.downloadBytes > 0))
      say(
        "\nThe running worker downloads chosen models. To do it now: schwartz-worker weights pull",
      )
    return out({ models })
  }).pipe(Effect.provide(runtime))

const pullHere = (wanted: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    // A node on a private network may name weights there too, once it has answered from there.
    const node = savedNode()
    yield* Effect.promise(() =>
      network
        .fetch(node.coordinatorUrl, { signal: AbortSignal.timeout(10_000) })
        .then((response) => response.body?.cancel())
        .catch(() => undefined),
    )
    const home = path("WORKER_HOME")
    const known = chosen(knownModelSpecs(home))
    const only = wanted.length === 0 ? null : new Set(wanted.map((w) => pick(known, w).digest))
    const missing = [...missingWeights(home, only)]
    for (const [digest, source] of missing)
      if (source === null)
        say(
          `weights ${digest.slice(0, 12)}: the node names no source for it; use \`schwartz-worker weights add <file>\``,
        )
    const sources = missing.flatMap(([, source]) => (source === null ? [] : [source]))
    yield* pullWeights(sources, { home, say, fetch: network.fetch }).pipe(
      Effect.catch((e) => Effect.die(new Error(e.message))),
    )
    if (sources.length < missing.length) process.exitCode = 1
    return out({ downloaded: sources.map((s) => s.digest) })
  })

const dropModels = (wanted: ReadonlyArray<string>) =>
  Effect.sync(() => {
    const home = path("WORKER_HOME")
    const all = chosen(new Map([...knownModelSpecs(home), ...oldModelSpecs(home)]))
    const dropped = wanted.map((w) => pick(all, w).digest)
    for (const digest of dropped) dropModelSpec(home, digest)
    return out({ dropped })
  })

/** The program ends with this when it should be started again. The service manager does that. */
const START_AGAIN = 75

/**
 * What the `schwartz-worker` command uses of this program to update it (launcher.sh). Some print for
 * a shell to read. None changes a setting: those are on the host, where this program cannot write.
 */
const forLauncher = Effect.gen(function* () {
  const [name, first, second] = args
  if (name === "release-key" && first !== undefined) {
    if (!Schema.is(PublicKey)(first))
      throw new Error("That is not a release key. It is one word of 122 letters, digits, - and _.")
    return say(words(first))
  }
  if (name === "home") {
    const home = path("WORKER_HOME")
    yield* lockHome(home)
    try {
      if (first === "save") return saveHome(home)
      if (first === "restore") return restoreHome(home)
      return forgetHome(home)
    } catch (e) {
      // Only the code: the message names files, and the worker's container chooses their names.
      const code = (e as NodeJS.ErrnoException).code ?? "unknown error"
      say(`The worker's data could not be copied: ${code}`)
      // The command tells this from a home that another worker uses.
      process.exitCode = first === "save" ? 2 : 1
      return
    }
  }
  if (name === "restart") return askRestart(path("WORKER_HOME"), first ?? "")
  const { coordinatorUrl } = savedNode()
  // Plain, so that it is told to the operator.
  const failure = (e: unknown): never => {
    throw new Error(`No update from the node: ${e instanceof Error ? e.message : e}`)
  }
  if (name === "bundle")
    return yield* Effect.promise(() =>
      fetchBundle(network.fetch, coordinatorUrl, first ?? "", Number(second), process.stdout).catch(
        failure,
      ),
    )
  const settings = updateSettings()
  const offer = yield* Effect.promise(() =>
    askForUpdate(network.fetch, coordinatorUrl, settings).catch(failure),
  )
  const text = describeOffer(offer, settings)
  if (text !== null) say(text)
  if ("update" in offer) {
    const { id, state, update } = offer
    process.stdout.write(
      `${[state, id, update.signedAt, update.commit, update.bundle, update.size].join(" ")}\n`,
    )
  } else process.stdout.write(`${offer.state}\n`)
  return
}).pipe(Effect.scoped)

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
    fetch: network.fetch,
    pollSeconds: number("POLL_SECONDS", 30),
    crashAfter: number("CRASH_AFTER", 0),
    updates: updateSettings(),
    updateSeconds: number("UPDATE_SECONDS", 600),
    restartSeen: process.env["RESTART_SEEN"] ?? "",
    trial: command === "run --trial",
  }
  if (command === "run --once") return out((yield* runOnce(config)) ?? { outcome: "none" })
  // A trial that is stopped from outside has not passed.
  if (config.trial) process.exitCode = 1
  if ((yield* runForever(config)) === "trial-passed") process.exitCode = 0
  else {
    say("Ending to be started again: an update is due, or its settings changed.")
    process.exitCode = START_AGAIN
  }
  return
}).pipe(Effect.provide(runtime))

const program = Effect.suspend(() => {
  if (command === "enroll") return enrollHere
  if (command === "doctor") return doctorHere
  const [noun, verb, ...rest] = args
  if (command === "model list") return chooseModels([])
  if (noun === "model" && verb === "choose" && rest.length > 0) return chooseModels(rest)
  if (noun === "model" && verb === "drop" && rest.length > 0) return dropModels(rest)
  if (noun === "weights" && verb === "pull") return pullHere(rest)
  if (["init", "run", "run --once", "run --trial"].includes(command)) return withRuntime
  if (["offer", "bundle", "home", "restart", "release-key"].includes(noun ?? "")) return forLauncher
  return Effect.promise(onFiles).pipe(Effect.map(out))
}).pipe(
  Effect.provide(
    FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, network.fetch))),
  ),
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
