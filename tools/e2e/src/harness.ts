/**
 * The M0 harness: compose stack on its own project and ports, then the real coordinator,
 * verifier and worker as separate processes, driven through the CLI contract only.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { workerIdOf } from "@schwartz/contracts"
import { FAKE_RUNTIME, fakeJobFile, fakeModelSpec } from "@schwartz/contracts/fixtures"
import { layerDatabase } from "@schwartz/db-schema"
import { ConfigProvider, Effect, Layer, ManagedRuntime } from "effect"
import { SqlClient } from "effect/sql"

const run = promisify(execFile)
export const ROOT = fileURLToPath(new URL("../../../", import.meta.url))
const NODE = process.execPath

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

export const waitFor = async <A>(
  what: string,
  probe: () => Promise<A | undefined | false>,
  seconds = 60,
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

const spawnProc = (script: string, args: Array<string>, env: NodeJS.ProcessEnv): Proc => {
  const child = spawn(NODE, [join(ROOT, script), ...args], { cwd: ROOT, env })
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
  /** Enrolls a worker made by `worker init` as a new operator. */
  addWorker(name: string): Promise<WorkerHandle>
  /** Registers the runtime and model spec, and adds one fake job. */
  addJob(reference: string): Promise<string>
  /** The coordinator's `enroll` for a request the caller built. */
  enroll(request: unknown, operator: string): Promise<unknown>
  startVerifier(): Proc
}

/** A fresh database, bucket and coordinator key, with a coordinator serving on a free port. */
export const startScenario = async (): Promise<{
  scenario: Scenario
  close: () => Promise<void>
}> => {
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

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_URL: pgUrl(database),
      S3_ENDPOINT: `http://127.0.0.1:${S3_PORT}`,
      S3_BUCKET: `e2e-${randomUUID()}`,
      S3_ACCESS_KEY_ID: "schwartz",
      S3_SECRET_ACCESS_KEY: "schwartz-local",
      COORDINATOR_KEY_FILE: join(dir, "coordinator.key"),
      HOST: "127.0.0.1",
      PORT: "0",
      ACCEPT_SECONDS: String(ACCEPT_SECONDS),
      LEASE_SECONDS: String(LEASE_SECONDS),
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
          COORDINATOR_URL: proxyUrl,
          COORDINATOR_PUBLIC_KEY: publicKey,
          WORKER_HOME: home,
          POLL_SECONDS: "1",
          ...extra,
        })
        const init = spawnProc("apps/worker/src/main.ts", ["init"], workerEnv())
        if ((await init.exited) !== 0) throw new Error(`worker init failed: ${init.stderr()}`)
        const request = JSON.parse(init.stdout()) as { machineKeyId: string }
        await scenario.enroll(request, `op-${name}`)
        return {
          id: workerIdOf(request.machineKeyId),
          machineKeyId: request.machineKeyId,
          home,
          start: (extra) => {
            const proc = spawnProc("apps/worker/src/main.ts", ["run"], workerEnv(extra))
            procs.push(proc)
            return proc
          },
        }
      },
      addJob: async (reference) => {
        if (!prepared) {
          prepared = true
          await cli("runtime", "add", FAKE_RUNTIME.artifactDigest)
          await cli("model", "add", await scenario.file("model-spec.json", fakeModelSpec))
        }
        const { jobId } = (await cli(
          "job",
          "add",
          await scenario.file(`${reference}.json`, {
            ...fakeJobFile,
            requesterReference: reference,
          }),
        )) as { jobId: string }
        return jobId
      },
      startVerifier: () => {
        const proc = spawnProc("services/verifier/src/main.ts", ["run"], env)
        procs.push(proc)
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
