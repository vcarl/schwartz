import {
  FAKE_RUNTIME,
  FAKE_WORKER_BUILD,
  fakeCompletion,
  fakeJobFile,
  fakeModelSpec,
} from "../src/fixtures.ts"
import {
  buildRequest,
  digestOf,
  type Execution,
  type HardwareProfile,
  hardwareIdOf,
  type ResultBody,
} from "../src/index.ts"

export const now = "2027-01-02T03:04:05.678Z"
export const uuid = "00000000-0000-4000-8000-000000000001"
export const digest = "ab".repeat(32)

export const hardwareProfile: HardwareProfile = {
  chip: "Apple M3 Max",
  cpuCores: 16,
  memoryBytes: 64 * 2 ** 30,
  gpus: [],
  os: "macOS 27.0",
}

export const executionFor = (item: number, sample: number): Execution => {
  const input = fakeJobFile.items[item]?.input
  if (input === undefined) throw new Error("no such item")
  const request = buildRequest(fakeModelSpec, input, { seed: 7, maxTokens: 64 })
  return {
    inputDigest: digestOf(input),
    sample,
    seed: 7,
    requestDigest: request.digest,
    ...fakeCompletion(request.bytes),
    timing: {
      timeToFirstTokenMs: 1.5,
      prefillTokensPerSecond: 100,
      decodeTokensPerSecond: 50,
      wallTimeMs: 20,
    },
    peakMemoryBytes: 1024,
  }
}

export const resultBody: ResultBody = {
  header: {
    ticketDigest: digest,
    jobId: uuid,
    workload: "eval",
    modelSpecDigest: digestOf(fakeModelSpec),
    workerId: "0123456789ab",
    hardwareId: hardwareIdOf(hardwareProfile),
    hardwareProfile,
    runtime: FAKE_RUNTIME,
    weightsDigests: fakeModelSpec.weightsDigests,
    chatTemplateDigest: fakeModelSpec.chatTemplateDigest,
    startedAt: now,
    finishedAt: now,
    workerBuild: FAKE_WORKER_BUILD,
  },
  executions: [executionFor(0, 0), executionFor(1, 0)],
}
