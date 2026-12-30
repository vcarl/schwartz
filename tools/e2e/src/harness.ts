/**
 * The M0 harness: compose stack on its own project and ports, then the real coordinator,
 * verifier and worker as separate processes, driven through the CLI contract only.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { createConnection, createServer as createTcpServer } from "node:net"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  digestOf,
  exportPrivateKey,
  generateKeyPair,
  type ModelSpec,
  workerIdOf,
} from "@schwartz/contracts"
import { FAKE_RUNTIME, fakeJobFile, fakeModelSpec } from "@schwartz/contracts/fixtures"
import type { JobFile } from "@schwartz/contracts/job-file"
import { layerDatabase } from "@schwartz/db-schema"
import { AwsClient } from "aws4fetch"
import { ConfigProvider, Effect, Layer, ManagedRuntime } from "effect"
import { SqlClient } from "effect/sql"
import { expect, onTestFailed } from "vitest"
import { reviewDir, writeLogs } from "./review.ts"

const run = promisify(execFile)
export const ROOT = fileURLToPath(new URL("../../../", import.meta.url))
const NODE = process.execPath

// For git, here and in all that the tests start: a credential helper of the person who runs them must
// not learn, or offer, a push token.
process.env["GIT_CONFIG_NOSYSTEM"] = "1"
process.env["GIT_CONFIG_GLOBAL"] = "/dev/null"
process.env["GIT_TERMINAL_PROMPT"] = "0"

const PG_PORT = process.env["SCHWARTZ_PG_PORT"] ?? "55433"
const S3_PORT = process.env["SCHWARTZ_S3_PORT"] ?? "58083"
const stackEnv = {
  ...process.env,
  SCHWARTZ_STACK: process.env["SCHWARTZ_STACK"] ?? "e2e",
  SCHWARTZ_PG_PORT: PG_PORT,
  SCHWARTZ_S3_PORT: S3_PORT,
}

/** Short leases so that expiry is observable in seconds (SPEC §4.6 uses 2 minutes and 60). */
export const ACCEPT_SECONDS = 4
export const LEASE_SECONDS = 4

/** Starts the compose stack; the returned function removes it and its data. */
export const startStack = async (): Promise<() => Promise<void>> => {
  const compose = (...args: Array<string>) =>
    run("docker", ["compose", ...args], { cwd: ROOT, env: stackEnv })
  const stop = async () => void (await compose("down", "-v", "--remove-orphans"))
  try {
    await compose("up", "-d", "--wait")
  } catch (e) {
    await stop().catch(() => undefined)
    throw e
  }
  return stop
}

const pgUrl = (database: string) => `postgres://schwartz:schwartz@127.0.0.1:${PG_PORT}/${database}`
const connect = (database: string) =>
  ManagedRuntime.make(
    layerDatabase.pipe(
      Layer.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ DATABASE_URL: pgUrl(database) })),
      ),
    ),
  )

/** What stands in for a machine with Docker in these tests: `docker:29.10.2-cli`. */
export const DOCKER_CLI =
  "docker@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439"

/**
 * The address at which a container reaches this host: what Docker itself says `host-gateway` is,
 * which is the bridge's gateway on native Linux and the VM's host address on Docker Desktop. A name
 * such as host.docker.internal exists only on the latter.
 */
let hostIp: Promise<string> | undefined
export const containerHostIp = (): Promise<string> =>
  (hostIp ??= run("docker", [
    ...["run", "--rm", "--add-host", "probe.invalid:host-gateway", "--entrypoint", "grep"],
    ...[DOCKER_CLI, "probe.invalid", "/etc/hosts"],
  ]).then(({ stdout }) => {
    const ip = stdout.trim().split(/\s+/)[0]
    if (ip === undefined || ip === "") throw new Error(`no host-gateway address in: ${stdout}`)
    return ip
  }))

/** Forwards `0.0.0.0:<port>` to `127.0.0.1:<to>`, for a service that the stack binds to loopback only. */
const forward = async (to: number): Promise<{ port: number; close: () => Promise<void> }> => {
  const sockets = new Set<import("node:net").Socket>()
  const server = createTcpServer((client) => {
    const upstream = createConnection(to, "127.0.0.1")
    for (const socket of [client, upstream]) {
      sockets.add(socket)
      socket.on("close", () => sockets.delete(socket))
      socket.on("error", () => socket.destroy())
    }
    client.pipe(upstream)
    upstream.pipe(client)
  })
  await new Promise<void>((r) => server.listen(0, "0.0.0.0", r))
  const address = server.address()
  return {
    port: typeof address === "object" && address !== null ? address.port : 0,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise((r) => server.close(r))
    },
  }
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer()
    probe.once("error", reject)
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address()
      probe.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0))
    })
  })

export const waitFor = async <A>(
  what: string,
  probe: () => Promise<A | undefined | false>,
  seconds = 120,
): Promise<A> => {
  const until = Date.now() + seconds * 1000
  for (;;) {
    const found = await probe()
    if (found !== undefined && found !== false) return found
    if (Date.now() > until) throw new Error(`timed out after ${seconds}s waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 250))
  }
}

export interface Proc {
  readonly child: ChildProcess
  /** Resolves with the exit code, or the signal name when it died of one. */
  readonly exited: Promise<number | string>
  readonly stdout: () => string
  readonly stderr: () => string
}

const spawnProc = (script: string, args: Array<string>, env: NodeJS.ProcessEnv): Proc =>
  spawnCommand(NODE, [join(ROOT, script), ...args], env)

export const spawnCommand = (
  command: string,
  args: Array<string>,
  env: NodeJS.ProcessEnv,
): Proc => {
  const child = spawn(command, args, { cwd: ROOT, env })
  let out = ""
  let err = ""
  child.stdout?.on("data", (d: Buffer) => {
    out += d
  })
  child.stderr?.on("data", (d: Buffer) => {
    err += d
  })
  const exited = new Promise<number | string>((resolve) =>
    child.on("exit", (code, signal) => resolve(code ?? signal ?? "unknown")),
  )
  return { child, exited, stdout: () => out, stderr: () => err }
}

/** A runtime build, weights and model spec for `RUNTIME=llamacpp`: the stand-in or the real thing. */
export interface RuntimeKit {
  /** For the worker process: RUNTIME, RUNTIME_DIR, LLAMA_SERVER. */
  readonly env: Readonly<Record<string, string>>
  readonly runtimeBuild: string
  readonly weightsFile: string
  readonly modelSpec: ModelSpec
}

export interface ScenarioOptions {
  /** Default: the fake runtime. */
  readonly kit?: RuntimeKit
  /** Serve the console build (`apps/console/dist`) at the coordinator's root. */
  readonly console?: boolean
  /** Listen on every interface, and tell workers to come at the host's address as containers see it. */
  readonly reachableFromContainers?: boolean
  readonly acceptSeconds?: number
  readonly leaseSeconds?: number
}

/** A worker home that joins the way a person does: the command the console shows, then `run`. */
export interface JoinedHome {
  readonly home: string
  /** Runs a command line with `schwartz-worker` on the PATH, e.g. the console's `enroll` command. */
  shell(command: string): Proc
  /** `schwartz-worker run`. */
  start(env?: NodeJS.ProcessEnv): Proc
}

export interface WorkerHandle {
  readonly id: string
  readonly machineKeyId: string
  readonly home: string
  /** Starts `worker run`. `FAKE_RUNTIME_*` go in `env`. */
  start(env?: NodeJS.ProcessEnv): Proc
}

export interface Scenario {
  readonly coordinatorUrl: string
  readonly coordinatorPublicKey: string
  /** The node id: the first coordinator key's id (SPEC §6.4). */
  readonly node: string
  /** Every response body that went to a worker started here, as text. */
  readonly workerResponses: Array<string>
  /** Runs a coordinator command and parses its stdout. */
  cli(...args: Array<string>): Promise<unknown>
  /** Database access for assertions only. */
  query<A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>): Promise<A>
  /** Writes JSON to a temp file for a command that takes a path. */
  file(name: string, value: unknown): Promise<string>
  /** The console's origin, which passkeys are bound to (`localhost`, not the listening address). */
  readonly origin: string
  /** A new worker home with `schwartz-worker` on the PATH of what it runs. */
  joinHome(name: string): Promise<JoinedHome>
  /** Enrolls a worker made by `worker init` as a new operator. */
  addWorker(name: string): Promise<WorkerHandle>
  /** Registers the runtime and model spec, and adds a job (default: `fakeJobFile`) for them. */
  addJob(reference: string, job?: JobFile): Promise<string>
  /** The bytes of an accepted result, from the artifact store. */
  resultBytes(resultDigest: string): Promise<Uint8Array>
  /** A path under the scenario's temp directory. */
  readonly dir: string
  /**
   * Makes the node's repository from the one at `from`, in place of any it had, and returns the
   * address at which the owner pushes to it, push token included (README, The node's code).
   */
  hostCode(from: string): Promise<string>
  /** The owner's release key, which the node knows the public half of. */
  readonly releaseKey: { readonly file: string; readonly releaseKey: string }
  /** The coordinator's `enroll` for a request the caller built. */
  enroll(request: unknown, operator: string): Promise<unknown>
  startVerifier(): Proc
}

/** A fresh database, bucket and coordinator key, with a coordinator serving on a free port. */
export const startScenario = async (
  options: ScenarioOptions = {},
): Promise<{
  scenario: Scenario
  close: () => Promise<void>
}> => {
  const kit = options.kit
  const dir = await mkdtemp(join(tmpdir(), "schwartz-e2e-"))
  const database = `e2e_${randomUUID().replaceAll("-", "")}`
  const admin = connect("schwartz")
  const stops: Array<() => Promise<unknown>> = []
  const close = async () => {
    for (const stop of stops.reverse()) await stop().catch(() => undefined)
    await admin
      .runPromise(sqlStatement(`DROP DATABASE ${database} WITH (FORCE)`))
      .catch(() => undefined)
    await admin.dispose()
    await rm(dir, { recursive: true, force: true })
  }
  try {
    await admin.runPromise(sqlStatement(`CREATE DATABASE ${database}`))
    const db = connect(database)
    stops.push(() => db.dispose())

    // A fixed port: the node's address (ORIGIN) has to be known before it is listening, since the
    // `invite` command prints links that start with it.
    const port = await freePort()
    const containerHost = options.reachableFromContainers ? await containerHostIp() : ""
    // The stack's S3 is on loopback; containers reach it through this forwarder, for this scenario only.
    const s3Forward = options.reachableFromContainers
      ? await forward(Number(process.env["SCHWARTZ_S3_PORT"] ?? "58083"))
      : undefined
    if (s3Forward !== undefined) stops.push(() => s3Forward.close())
    const release = generateKeyPair()
    const releaseKey = { file: join(dir, "release.key"), releaseKey: release.publicKey }
    await writeFile(releaseKey.file, exportPrivateKey(release), { mode: 0o600 })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      RELEASE_KEY: releaseKey.releaseKey,
      DATABASE_URL: pgUrl(database),
      S3_ENDPOINT: `http://127.0.0.1:${S3_PORT}`,
      S3_BUCKET: `e2e-${randomUUID()}`,
      S3_ACCESS_KEY_ID: "schwartz",
      S3_SECRET_ACCESS_KEY: "schwartz-local",
      COORDINATOR_KEY_FILE: join(dir, "coordinator.key"),
      HOST: options.reachableFromContainers ? "0.0.0.0" : "127.0.0.1",
      PORT: String(port),
      ORIGIN: `http://localhost:${port}`,
      REPOSITORY_DIR: join(dir, "node.git"),
      ...(options.reachableFromContainers
        ? {
            ALLOW_HTTP: "1",
            PUBLIC_URL: `http://${containerHost}:${port}`,
            S3_PUBLIC_ENDPOINT: `http://${containerHost}:${s3Forward?.port}`,
          }
        : {}),
      ...(options.console ? { CONSOLE_DIR: `${ROOT}apps/console/dist` } : {}),
      ACCEPT_SECONDS: String(options.acceptSeconds ?? ACCEPT_SECONDS),
      LEASE_SECONDS: String(options.leaseSeconds ?? LEASE_SECONDS),
      // The only worker gets a job that it failed again at once, or a test would wait ten minutes.
      RETRY_SECONDS: "1",
    }
    const coordinator = (args: Array<string>) =>
      spawnProc("services/coordinator/src/main.ts", args, env)
    const cli = async (...args: Array<string>): Promise<unknown> => {
      const proc = coordinator(args)
      const code = await proc.exited
      if (code !== 0)
        throw new Error(`coordinator ${args.join(" ")} exited ${code}: ${proc.stderr()}`)
      return JSON.parse(proc.stdout())
    }

    const { publicKey, keyId } = (await cli("keygen")) as { publicKey: string; keyId: string }
    await cli("migrate")
    const serve = coordinator(["serve"])
    stops.push(async () => {
      serve.child.kill("SIGTERM")
      await serve.exited
    })
    const listening = await waitFor(
      "the coordinator to listen",
      async () => /"listening":"([^"]+)"/.exec(serve.stdout())?.[1],
      30,
    ).catch((e) => {
      throw new Error(`${e.message}\n${serve.stderr()}`)
    })

    // Workers talk to the coordinator through this, so the test sees every response they got.
    const workerResponses: Array<string> = []
    const proxy: Server = createServer(async (req, res) => {
      const chunks: Array<Buffer> = []
      for await (const c of req) chunks.push(c as Buffer)
      const upstream = await fetch(listening + (req.url ?? "/"), {
        method: req.method ?? "GET",
        headers: { "content-type": req.headers["content-type"] ?? "application/json" },
        ...(req.method === "GET" ? {} : { body: Buffer.concat(chunks) }),
      })
      const body = await upstream.text()
      workerResponses.push(body)
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "" })
      res.end(body)
    })
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r))
    stops.push(() => new Promise((r) => proxy.close(r)))
    const proxyAddress = proxy.address()
    const proxyUrl = `http://127.0.0.1:${typeof proxyAddress === "object" ? proxyAddress?.port : 0}`

    const procs: Array<Proc> = []
    // Every process by name, for the logs of a failed test (REVIEW_DIR).
    const named: Array<[string, Proc]> = [["coordinator", serve]]
    if (reviewDir !== undefined)
      try {
        onTestFailed(() =>
          writeLogs(
            expect.getState().currentTestName ?? "test",
            named.map(([name, p]) => [name, `${p.stdout()}\n${p.stderr()}`] as const),
          ),
        )
      } catch {
        // Not inside a test (a `beforeAll`): there is no test to attach the logs to.
      }
    stops.push(async () => {
      for (const p of procs) p.child.kill("SIGTERM")
      await Promise.all(procs.map((p) => p.exited))
    })

    let prepared = false
    const scenario: Scenario = {
      coordinatorUrl: listening,
      coordinatorPublicKey: publicKey,
      node: keyId,
      workerResponses,
      cli,
      query: (effect) => db.runPromise(effect),
      file: async (name, value) => {
        const path = join(dir, name)
        await writeFile(path, JSON.stringify(value))
        return path
      },
      enroll: async (request, operator) =>
        cli("enroll", await scenario.file(`${randomUUID()}.json`, request), "--operator", operator),
      addWorker: async (name) => {
        const home = join(dir, `worker-${name}`)
        await mkdir(home)
        const workerEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
          ...env,
          // The node's setting, and by the same name the worker's pin, which it does not have yet.
          RELEASE_KEY: "",
          COORDINATOR_URL: proxyUrl,
          COORDINATOR_PUBLIC_KEY: publicKey,
          // Relative, as an operator may well give it.
          WORKER_HOME: relative(ROOT, home),
          POLL_SECONDS: "1",
          RUNTIME: "fake",
          ...kit?.env,
          ...extra,
        })
        const init = spawnProc("apps/worker/src/main.ts", ["init"], workerEnv())
        if ((await init.exited) !== 0) throw new Error(`worker init failed: ${init.stderr()}`)
        const request = JSON.parse(init.stdout()) as { machineKeyId: string }
        if (kit !== undefined) {
          const specFile = await scenario.file(`${name}-model-spec.json`, kit.modelSpec)
          for (const args of [
            ["weights", "add", kit.weightsFile],
            ["model", "add", specFile],
          ]) {
            const add = spawnProc("apps/worker/src/main.ts", args, workerEnv())
            if ((await add.exited) !== 0) throw new Error(`worker ${args[0]} add: ${add.stderr()}`)
          }
        }
        await scenario.enroll(request, `op-${name}`)
        return {
          id: workerIdOf(request.machineKeyId),
          machineKeyId: request.machineKeyId,
          home,
          start: (extra) => {
            const proc = spawnProc("apps/worker/src/main.ts", ["run"], workerEnv(extra))
            procs.push(proc)
            named.push([`worker-${name}`, proc])
            return proc
          },
        }
      },
      addJob: async (reference, job = fakeJobFile) => {
        const model = kit?.modelSpec ?? fakeModelSpec
        if (!prepared) {
          prepared = true
          const build = kit?.runtimeBuild ?? FAKE_RUNTIME.artifactDigest
          await cli("runtime", "add", model.runtimeFamily, build)
          await cli("model", "add", await scenario.file("model-spec.json", model))
        }
        const { jobId } = (await cli(
          "job",
          "add",
          await scenario.file(`${reference}.json`, {
            ...job,
            modelSpecDigest: digestOf(model),
            requesterReference: reference,
          }),
        )) as { jobId: string }
        return jobId
      },
      dir,
      releaseKey,
      hostCode: async (from) => {
        await rm(join(dir, "node.git"), { recursive: true, force: true })
        await cli("repository", "create", from)
        const { token } = (await cli("repository", "token")) as { token: string }
        return `${listening.replace("://", `://owner:${token}@`)}/schwartz.git`
      },
      origin: `http://localhost:${new URL(listening).port}`,
      joinHome: async (name) => {
        const home = join(dir, `home-${name}`)
        const bin = join(dir, "bin")
        await mkdir(home)
        await mkdir(bin, { recursive: true })
        const wrapper = join(bin, "schwartz-worker")
        await writeFile(
          wrapper,
          `#!/bin/sh\nexec "${NODE}" "${ROOT}apps/worker/src/main.ts" "$@"\n`,
        )
        await chmod(wrapper, 0o755)
        const workerEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
          ...process.env,
          PATH: `${bin}:${process.env["PATH"]}`,
          WORKER_HOME: home,
          POLL_SECONDS: "1",
          RUNTIME: "fake",
          ...kit?.env,
          ...extra,
        })
        const track = (proc: Proc) => {
          procs.push(proc)
          named.push([`worker-${name}`, proc])
          return proc
        }
        return {
          home,
          shell: (command) => track(spawnCommand("sh", ["-c", command], workerEnv())),
          start: (extra) =>
            track(spawnCommand("sh", ["-c", "schwartz-worker run"], workerEnv(extra))),
        }
      },
      resultBytes: async (resultDigest) => {
        const aws = new AwsClient({
          accessKeyId: "schwartz",
          secretAccessKey: "schwartz-local",
          service: "s3",
          region: "auto",
        })
        const response = await aws.fetch(
          `${env["S3_ENDPOINT"]}/${env["S3_BUCKET"]}/results/${resultDigest}`,
        )
        if (!response.ok) throw new Error(`reading result ${resultDigest}: ${response.status}`)
        return new Uint8Array(await response.arrayBuffer())
      },
      startVerifier: () => {
        const proc = spawnProc("services/verifier/src/main.ts", ["run"], env)
        procs.push(proc)
        named.push(["verifier", proc])
        return proc
      },
    }
    return { scenario, close }
  } catch (e) {
    await close()
    throw e
  }
}

const sqlStatement = (statement: string) =>
  SqlClient.SqlClient.pipe(Effect.flatMap((sql) => sql.unsafe(statement)))
