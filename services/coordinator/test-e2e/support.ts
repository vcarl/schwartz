/** A worker written from the wire contract alone, and jobs for it. */
import { type ChildProcess, execFile, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { promisify } from "node:util"
import {
  type Advertisement,
  type Assignment,
  buildRequest,
  digestOf,
  type EnrollmentRequest,
  type Envelope,
  type Execution,
  encodeResult,
  generateKeyPair,
  type HardwareProfile,
  hardwareIdOf,
  type ModelSpec,
  type ResultBody,
  signObject,
  type Ticket,
  workerIdOf,
} from "@schwartz/contracts"
import {
  FAKE_RUNTIME,
  FAKE_WORKER_BUILD,
  fakeCompletion,
  fakeJobFile,
  fakeModelSpec,
} from "@schwartz/contracts/fixtures"
import type { JobFile } from "@schwartz/contracts/job-file"

export const s3 = {
  S3_ENDPOINT: `http://127.0.0.1:${process.env["SCHWARTZ_S3_PORT"] ?? "58081"}`,
  S3_BUCKET: `coordinator-${randomUUID()}`,
  S3_ACCESS_KEY_ID: "schwartz",
  S3_SECRET_ACCESS_KEY: "schwartz-local",
}

const hardwareProfile: HardwareProfile = {
  chip: "Test CPU",
  cpuCores: 8,
  memoryBytes: 2 ** 34,
  gpus: [],
  os: "Linux 6",
}

/** A spec of its own keeps one test's jobs from another test's workers. */
export const newModel = (): ModelSpec => ({ ...fakeModelSpec, name: `fake-${randomUUID()}` })

export const jobFor = (model: ModelSpec, over: Partial<JobFile> = {}): JobFile => ({
  ...fakeJobFile,
  requesterReference: randomUUID(),
  modelSpecDigest: digestOf(model),
  ...over,
})

export const newWorker = (node: string, model: ModelSpec) => {
  const pair = generateKeyPair()
  const workerId = workerIdOf(pair.keyId)
  const advertisement = (signedAt: string): Advertisement =>
    signObject(pair, {
      kind: "advertisement",
      workerId,
      hardwareClass: "test-cpu",
      runtimeBuilds: [FAKE_RUNTIME.artifactDigest],
      modelSpecs: [digestOf(model)],
      region: "US",
      availability: { status: "online" },
      maxMemoryForJobs: 2 ** 33,
      signedAt,
    })
  return {
    pair,
    workerId,
    advertisement,
    enrollmentRequest: (signedAt: string, token: string | null = null): EnrollmentRequest =>
      signObject(pair, {
        kind: "enrollment-request",
        node,
        token,
        machinePublicKey: pair.publicKey,
        machineKeyId: pair.keyId,
        platform: "linux",
        hardwareProfile,
        hardwareId: hardwareIdOf(hardwareProfile),
        hardwareClass: "test-cpu",
        workerBuild: FAKE_WORKER_BUILD,
        signedAt,
      }),
    envelope: (ticket: Ticket, body: ResultBody, over: Partial<Envelope> = {}): Envelope => {
      const { signature: _, ...unsigned } = {
        kind: "result" as const,
        ticketDigest: digestOf(ticket),
        resultDigest: encodeResult(body).digest,
        executionCount: body.executions.length,
        machineKeyId: pair.keyId,
        signedAt: body.header.finishedAt,
        signature: "",
        ...over,
      }
      return signObject(pair, unsigned)
    },
  }
}
export type TestWorker = ReturnType<typeof newWorker>

/** What an honest worker answers. */
export const run = (ticket: Ticket, spec: ModelSpec, at: string): ResultBody => {
  const inputs = new Map(fakeJobFile.items.map((i) => [digestOf(i.input), i.input]))
  const executions = ticket.inputs.flatMap((inputDigest, i) =>
    (ticket.seeds[i] ?? []).map((seed, sample): Execution => {
      const input = inputs.get(inputDigest)
      if (input === undefined) throw new Error("no such input")
      const request = buildRequest(spec, input, { seed, maxTokens: ticket.maxTokens })
      return {
        inputDigest,
        sample,
        seed,
        requestDigest: request.digest,
        ...fakeCompletion(request.bytes),
        timing: {
          timeToFirstTokenMs: 1,
          prefillTokensPerSecond: 100,
          decodeTokensPerSecond: 50,
          wallTimeMs: 250,
        },
        peakMemoryBytes: 1024,
      }
    }),
  )
  return {
    header: {
      ticketDigest: digestOf(ticket),
      jobId: ticket.jobId,
      workload: "eval",
      modelSpecDigest: ticket.modelSpecDigest,
      workerId: ticket.workerId,
      hardwareId: hardwareIdOf(hardwareProfile),
      hardwareProfile,
      runtime: FAKE_RUNTIME,
      weightsDigests: spec.weightsDigests,
      chatTemplateDigest: spec.chatTemplateDigest,
      startedAt: at,
      finishedAt: at,
      workerBuild: FAKE_WORKER_BUILD,
    },
    executions,
  }
}

export type PollResponse = { readonly assignment: Assignment | null }

const main = join(import.meta.dirname, "../src/main.ts")
export type Env = Record<string, string | undefined>

export const iso = (offset = 0) => new Date(Date.now() + offset).toISOString()

export const writeJson = (directory: string, value: unknown) => {
  const path = join(directory, `${digestOf(value)}.json`)
  writeFileSync(path, JSON.stringify(value))
  return path
}

export const execCli = (env: Env, ...args: ReadonlyArray<string>) =>
  promisify(execFile)(process.execPath, [main, ...args], { env })

/** Runs one coordinator command, and parses what it prints. */
export const runCli = async <A>(env: Env, ...args: ReadonlyArray<string>): Promise<A> => {
  const { stdout } = await execCli(env, ...args)
  return JSON.parse(stdout)
}

/** Starts `serve`, and returns once it listens. */
export const serve = async (
  env: Env,
  program = main,
): Promise<{ server: ChildProcess; base: string }> => {
  const server = spawn(process.execPath, [program, "serve"], {
    env,
    stdio: ["ignore", "pipe", "inherit"],
  })
  for await (const line of createInterface({ input: server.stdout }))
    return { server, base: JSON.parse(line).listening }
  throw new Error("serve exited")
}

/** Posts worker requests, and adds every response body to `sent`. */
export const client = (
  to: () => { readonly base: string; readonly node: string },
  sent: Array<string> = [],
) => {
  const post = async (path: string, body: unknown, signal?: AbortSignal, headers = {}) => {
    const response = await fetch(`${to().base}/v2/worker/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: signal ?? null,
    })
    const text = await response.text()
    sent.push(text)
    return { status: response.status, body: text === "" ? null : JSON.parse(text) }
  }
  const send = (
    worker: TestWorker,
    kind: string,
    fields: object,
    over: object = {},
    signal?: AbortSignal,
  ) =>
    post(
      kind,
      signObject(worker.pair, {
        kind,
        node: to().node,
        machineKeyId: worker.pair.keyId,
        signedAt: iso(),
        ...fields,
        ...over,
      }),
      signal,
    )
  const poll = (worker: TestWorker, over: object = {}) =>
    send(worker, "poll", { advertisement: worker.advertisement(iso()) }, over)
  return { post, send, poll }
}
