/** A worker written from the wire contract alone, and jobs for it. */
import { randomUUID } from "node:crypto"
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
  gpu: null,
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
    enrollmentRequest: (signedAt: string): EnrollmentRequest =>
      signObject(pair, {
        kind: "enrollment-request",
        node,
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
      const request = buildRequest(spec, input, seed)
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
