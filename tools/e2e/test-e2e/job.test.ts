import {
  buildRequest,
  digestOf,
  INTAKE_CHECKS,
  type LogEntry,
  verifyLogChain,
  verifyObject,
} from "@schwartz/contracts"
import { fakeCompletion, fakeJobFile, fakeModelSpec } from "@schwartz/contracts/fixtures"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type Scenario, startScenario } from "../src/harness.ts"
import { EXECUTIONS, runOneJob } from "../src/job.ts"
import { grades, logEntries, only, receipts, tickets, usage } from "../src/queries.ts"

let s: Scenario
let close: (() => Promise<void>) | undefined
let jobId: string
let workerId: string

beforeAll(async () => {
  ;({ scenario: s, close } = await startScenario())
  ;({
    jobId,
    worker: { id: workerId },
  } = await runOneJob(s))
})
afterAll(() => close?.())

describe("one queued job, start to finish", () => {
  it("is leased, executed, sealed, uploaded, accepted, receipted and graded", async () => {
    const { ticket, state, attempt, workerId: holder } = only(await tickets(s))
    expect(state).toBe("accepted")
    expect(attempt).toBe(1)
    expect(holder).toBe(workerId)
    // Ticket: the coordinator's signature, issued by this node to this worker for this job.
    expect(verifyObject(s.coordinatorPublicKey, ticket)).toBe(true)
    expect(ticket).toMatchObject({ node: s.node, coordinatorKeyId: s.node, jobId, workerId })
    expect(ticket.inputs).toEqual(fakeJobFile.items.map((i) => digestOf(i.input)))

    // Receipt: signed, accepted, every check passed, bound to the ticket.
    const receipt = only(await receipts(s))
    expect(verifyObject(s.coordinatorPublicKey, receipt)).toBe(true)
    expect(receipt).toMatchObject({
      verdict: "accepted",
      failedCheck: null,
      reason: null,
      ticketDigest: digestOf(ticket),
      coordinatorKeyId: s.node,
    })
    expect(receipt.checks).toEqual(INTAKE_CHECKS)

    // Log: an unbroken chain from the coordinator key, holding the enrollment and the receipt.
    const log = await logEntries(s)
    expect(verifyLogChain(log)).toBe(true)
    expect(log[0]).toMatchObject({
      type: "coordinator-key",
      payload: { publicKey: s.coordinatorPublicKey, keyId: s.node },
    })
    expect(log.some((e) => e.type === "worker-enrolled" && e.payload.workerId === workerId)).toBe(
      true,
    )
    const entry: LogEntry | undefined = log[receipt.logIndex]
    expect(entry).toMatchObject({
      type: "receipt",
      payload: {
        receiptDigest: digestOf(receipt),
        resultDigest: receipt.resultDigest,
        ticketDigest: digestOf(ticket),
        workerId,
        verdict: "accepted",
      },
    })

    // Grades: fake/repeat is answered right, fake/sum wrong, for every sample.
    const repeat = digestOf(fakeJobFile.items[0]?.input)
    const rank = (g: { inputDigest: string; sample: number }) => `${g.inputDigest}/${g.sample}`
    const expected = fakeJobFile.items.flatMap((item) =>
      Array.from({ length: fakeJobFile.samples }, (_, sample) => ({
        inputDigest: digestOf(item.input),
        sample,
        score: digestOf(item.input) === repeat ? 1 : 0,
      })),
    )
    expect((await grades(s)).toSorted((a, b) => rank(a).localeCompare(rank(b)))).toEqual(
      expected.toSorted((a, b) => rank(a).localeCompare(rank(b))),
    )
    expect(JSON.stringify(await s.cli("job", "show", jobId))).toContain("accepted")
  })

  it("leaves a complete usage record for the ticket; worker and node counts are separate, and purpose never reached a worker", async () => {
    const { ticket } = only(await tickets(s))
    const record = only(await usage(s, jobId))
    expect(record).toMatchObject({
      node: s.node,
      requesterAccount: "owner",
      requesterReference: "job-1",
      operatorId: ticket.operatorId,
      workerId,
      jobId,
      ticketId: ticket.ticketId,
      attempt: 1,
      workload: "eval",
      purpose: "requested",
      modelSpecDigest: ticket.modelSpecDigest,
      runtimeBuild: ticket.runtimeBuild,
      attestationTier: "none",
      tokenLimit: fakeJobFile.maxTokens,
      serviceClass: "interruptible",
      outcome: "accepted",
      reason: null,
    })
    for (const t of [record.leasedAt, record.startedAt, record.finishedAt, record.acceptedAt])
      expect(t).not.toBeNull()

    // The tokens the fake runtime produced, counted from its own answers.
    const outputTokens = fakeJobFile.items
      .flatMap((item, i) =>
        Array.from({ length: fakeJobFile.samples }, (_, sample) => {
          const seed = ticket.seeds[i]?.[sample] ?? 0
          const { maxTokens } = ticket
          const request = buildRequest(fakeModelSpec, item.input, { seed, maxTokens })
          return fakeCompletion(request.bytes).tokens.ids.length
        }),
      )
      .reduce((a, b) => a + b, 0)
    const quantity = only(record.quantities)
    expect(quantity).toMatchObject({
      purpose: "requested",
      executionsRequested: EXECUTIONS,
      executionsCompleted: EXECUTIONS,
      executionsTruncated: 0,
    })
    expect(quantity.workerCounts.outputTokens).toBe(outputTokens)
    expect(quantity.nodeCounts.outputTokens).toBe(outputTokens)
    // Worker counts are what the worker claimed; the node measures only what it can see.
    expect(quantity.workerCounts.inputTokens).not.toBeNull()
    expect(quantity.nodeCounts.inputTokens).toBeNull()

    // SPEC §6.7: a worker never sees why a job exists.
    expect(s.workerResponses.length).toBeGreaterThan(0)
    for (const body of s.workerResponses) expect(body).not.toContain("purpose")
  })
})
