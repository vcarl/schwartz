/** A worker the test owns: its own key, speaking the worker API (SPEC §6.8) over plain HTTP. */
import {
  Assignment,
  buildRequest,
  digestOf,
  type Execution,
  encodeResult,
  generateKeyPair,
  type HardwareProfile,
  hardwareIdOf,
  type KeyPair,
  Receipt,
  signObject,
  type Ticket,
  workerIdOf,
} from "@schwartz/contracts"
import {
  FAKE_RUNTIME,
  FAKE_WORKER_BUILD,
  fakeCompletion,
  fakeJobFile,
} from "@schwartz/contracts/fixtures"
import { Schema } from "effect"
import type { Scenario } from "./harness.ts"

export interface Reply {
  readonly status: number
  readonly body: unknown
}

const now = () => new Date().toISOString()

const profile: HardwareProfile = {
  chip: "Fake Chip",
  cpuCores: 4,
  memoryBytes: 8 * 2 ** 30,
  gpus: [],
  os: "linux",
}
const hardwareClass = "fake-chip-8gb-cpu"

export class TestWorker {
  workerId: string
  /** The key id put in requests: the signer's own unless it impersonates. */
  machineKeyId: string
  readonly scenario: Scenario
  readonly key: KeyPair
  private constructor(scenario: Scenario, key: KeyPair) {
    this.scenario = scenario
    this.key = key
    this.workerId = workerIdOf(key.keyId)
    this.machineKeyId = key.keyId
  }

  /** Signs with its own key but claims to be `victim`. */
  impersonate(victim: TestWorker): this {
    this.workerId = victim.workerId
    this.machineKeyId = victim.machineKeyId
    return this
  }

  /** A worker with a fresh key; `enrolled: false` leaves the coordinator not knowing it. */
  static async make(scenario: Scenario, name: string, enrolled = true): Promise<TestWorker> {
    const worker = new TestWorker(scenario, generateKeyPair())
    if (enrolled) {
      await scenario.enroll(
        signObject(worker.key, {
          kind: "enrollment-request",
          node: scenario.node,
          token: null,
          machinePublicKey: worker.key.publicKey,
          machineKeyId: worker.key.keyId,
          platform: "linux",
          hardwareProfile: profile,
          hardwareId: hardwareIdOf(profile),
          hardwareClass,
          workerBuild: FAKE_WORKER_BUILD,
          signedAt: now(),
        }),
        `op-${name}`,
      )
    }
    return worker
  }

  /** Signs `{kind, node, machineKeyId, signedAt, ...fields}` and posts it. */
  async send(kind: string, fields: object = {}): Promise<Reply> {
    const body = signObject(this.key, {
      kind,
      node: this.scenario.node,
      machineKeyId: this.machineKeyId,
      signedAt: now(),
      ...fields,
    })
    const response = await fetch(`${this.scenario.coordinatorUrl}/v2/worker/${kind}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    const text = await response.text()
    return { status: response.status, body: text === "" ? null : JSON.parse(text) }
  }

  poll(): Promise<Reply> {
    const advertisement = signObject(this.key, {
      kind: "advertisement",
      workerId: this.workerId,
      hardwareClass,
      runtimeBuilds: [FAKE_RUNTIME.artifactDigest],
      modelSpecs: [fakeJobFile.modelSpecDigest],
      region: "US",
      availability: { status: "online" },
      maxMemoryForJobs: 2 ** 30,
      signedAt: now(),
    })
    return this.send("poll", { advertisement })
  }

  /** Polls until a ticket arrives. */
  async assignment(): Promise<Assignment> {
    const until = Date.now() + 120_000
    while (Date.now() < until) {
      const { status, body } = await this.poll()
      if (status !== 200) throw new Error(`poll answered ${status}: ${JSON.stringify(body)}`)
      const { assignment } = body as { assignment: unknown }
      if (assignment !== null) return Schema.decodeUnknownSync(Assignment)(assignment)
      await new Promise((r) => setTimeout(r, 500))
    }
    throw new Error("no assignment")
  }

  /** The first heartbeat accepts the ticket (SPEC §4.6). */
  heartbeat(ticket: Ticket, progress = 0): Promise<Reply> {
    return this.send("heartbeat", { ticketDigest: digestOf(ticket), progress })
  }

  upload(ticket: Ticket, resultDigest: string, size: number): Promise<Reply> {
    return this.send("upload", { ticketDigest: digestOf(ticket), resultDigest, size })
  }

  finalize(ticket: Ticket, resultDigest: string, executionCount: number): Promise<Reply> {
    const envelope = signObject(this.key, {
      kind: "result",
      ticketDigest: digestOf(ticket),
      resultDigest,
      executionCount,
      machineKeyId: this.machineKeyId,
      signedAt: now(),
    })
    return this.send("finalize", { envelope })
  }

  /** What an honest fake worker would upload for `assignment`. */
  result(assignment: Assignment): { bytes: Uint8Array; digest: string; executionCount: number } {
    const { ticket, modelSpec } = assignment
    const blobs = new Map(fakeJobFile.items.map((i) => [digestOf(i.input), i.input]))
    const executions: Array<Execution> = ticket.inputs.flatMap((inputDigest, i) =>
      Array.from({ length: ticket.samples }, (_, sample) => {
        const input = blobs.get(inputDigest)
        const seed = ticket.seeds[i]?.[sample]
        if (input === undefined || seed === undefined) throw new Error("unknown input or seed")
        const request = buildRequest(modelSpec, input, { seed, maxTokens: ticket.maxTokens })
        return {
          inputDigest,
          sample,
          seed,
          requestDigest: request.digest,
          ...fakeCompletion(request.bytes),
          timing: {
            timeToFirstTokenMs: 1,
            prefillTokensPerSecond: 100,
            decodeTokensPerSecond: 100,
            wallTimeMs: 5,
          },
          peakMemoryBytes: 1024,
        }
      }),
    )
    const body = encodeResult({
      header: {
        ticketDigest: digestOf(ticket),
        jobId: ticket.jobId,
        workload: "eval",
        modelSpecDigest: ticket.modelSpecDigest,
        workerId: this.workerId,
        hardwareId: hardwareIdOf(profile),
        hardwareProfile: profile,
        runtime: FAKE_RUNTIME,
        weightsDigests: modelSpec.weightsDigests,
        chatTemplateDigest: modelSpec.chatTemplateDigest,
        startedAt: ticket.issuedAt,
        finishedAt: now(),
        workerBuild: FAKE_WORKER_BUILD,
      },
      executions,
    })
    return { ...body, executionCount: executions.length }
  }

  /**
   * Heartbeat, upload `uploaded` (default: `bytes`) under `digest`, finalize. Stops at the first
   * answer that is not a success and returns it.
   */
  async submit(
    ticket: Ticket,
    result: { bytes: Uint8Array; digest: string; executionCount: number },
    uploaded: Uint8Array = result.bytes,
  ): Promise<Reply> {
    const beat = await this.heartbeat(ticket)
    if (beat.status !== 200) return beat
    const slot = await this.upload(ticket, result.digest, result.bytes.length)
    if (slot.status !== 200) return slot
    const put = await fetch((slot.body as { url: string }).url, { method: "PUT", body: uploaded })
    if (!put.ok) throw new Error(`PUT answered ${put.status}`)
    return this.finalize(ticket, result.digest, result.executionCount)
  }
}

export const receiptOf = (reply: Reply): Receipt => {
  if (reply.status !== 200) throw new Error(`expected a receipt, got ${JSON.stringify(reply)}`)
  return Schema.decodeUnknownSync(Receipt)(reply.body)
}

/** A receipt that must be an acceptance; the failure names the check and reason. */
export const acceptedReceipt = (reply: Reply): Receipt => {
  const receipt = receiptOf(reply)
  if (receipt.verdict !== "accepted")
    throw new Error(`rejected at ${receipt.failedCheck}: ${receipt.reason}`)
  return receipt
}
