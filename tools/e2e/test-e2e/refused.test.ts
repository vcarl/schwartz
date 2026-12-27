/** SPEC §5.3: what the coordinator refuses (checks 1-2: error, no receipt) or rejects (3-9: receipt). */
import { digestOf, verifyObject } from "@schwartz/contracts"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ACCEPT_SECONDS, LEASE_SECONDS, type Scenario, startScenario } from "../src/harness.ts"
import {
  executionCount,
  grades,
  jobState,
  logEntries,
  receipts,
  tickets,
  usage,
} from "../src/queries.ts"
import { acceptedReceipt, receiptOf, TestWorker } from "../src/worker-api.ts"

let s: Scenario
let close: (() => Promise<void>) | undefined

beforeEach(async () => {
  ;({ scenario: s, close } = await startScenario())
})
afterEach(() => close?.())

/** The ended ticket put the job back in the queue, and a poll leases it under a new ticket. */
const requeued = async (worker: TestWorker, jobId: string, endedTicketId: string) => {
  expect(await jobState(s, jobId)).toMatchObject({ state: "queued" })
  const again = await worker.assignment()
  expect(again.ticket.jobId).toBe(jobId)
  expect(again.ticket.ticketId).not.toBe(endedTicketId)
}

/** Nothing was accepted, nothing was graded. */
const nothingAccepted = async () => {
  expect((await receipts(s)).filter((r) => r.verdict === "accepted")).toEqual([])
  expect(await executionCount(s)).toBe(0)
  expect(await grades(s)).toEqual([])
}

describe("a result that must not be accepted", () => {
  it("is rejected at check body when the uploaded bytes differ from the signed digest", async () => {
    const worker = await TestWorker.make(s, "a")
    const jobId = await s.addJob("job-1")
    const { ticket, ...assignment } = await worker.assignment()
    const result = worker.result({ ticket, ...assignment })
    const changed = Buffer.from(result.bytes).toString().replace("tangerine", "tangerinX")
    const reply = await worker.submit(ticket, result, Buffer.from(changed))
    const receipt = receiptOf(reply)
    expect(receipt).toMatchObject({
      verdict: "rejected",
      failedCheck: "body",
      ticketDigest: digestOf(ticket),
    })
    expect(receipt.checks).toEqual(["envelope", "ticket"])
    expect(verifyObject(s.coordinatorPublicKey, receipt)).toBe(true)
    expect((await tickets(s))[0]?.state).toBe("rejected")
    expect(await jobState(s, jobId)).toMatchObject({ state: "queued" })
    await nothingAccepted()
  })

  it("is refused as ended when its ticket was already used", async () => {
    const worker = await TestWorker.make(s, "a")
    await s.addJob("job-1")
    const assignment = await worker.assignment()
    const result = worker.result(assignment)
    acceptedReceipt(await worker.submit(assignment.ticket, result))

    const again = await worker.submit(assignment.ticket, result)
    expect(again).toEqual({ status: 409, body: { _tag: "TicketNotLive", reason: "ended" } })
    expect((await receipts(s)).filter((r) => r.verdict === "accepted")).toHaveLength(1)
    expect(await executionCount(s)).toBe(result.executionCount)
  })

  it("is rejected at check body when an accepted result is submitted under a new ticket", async () => {
    const worker = await TestWorker.make(s, "a")
    await s.addJob("job-1")
    const first = await worker.assignment()
    const old = worker.result(first)
    acceptedReceipt(await worker.submit(first.ticket, old))

    await s.addJob("job-2")
    const second = await worker.assignment()
    expect(second.ticket.ticketId).not.toBe(first.ticket.ticketId)
    const receipt = receiptOf(await worker.submit(second.ticket, old))
    expect(receipt).toMatchObject({
      verdict: "rejected",
      failedCheck: "body",
      ticketDigest: digestOf(second.ticket),
    })
    expect((await receipts(s)).filter((r) => r.verdict === "accepted")).toHaveLength(1)
    expect(await executionCount(s)).toBe(old.executionCount)
  })

  it("is refused when the key is not enrolled", async () => {
    const enrolled = await TestWorker.make(s, "a")
    const stranger = await TestWorker.make(s, "b", false)
    await s.addJob("job-1")
    const assignment = await enrolled.assignment()
    const result = enrolled.result(assignment)

    const refused = { status: 403, body: { _tag: "RequestRefused", reason: "unknown-key" } }
    expect(await stranger.poll()).toEqual(refused)
    expect(
      await stranger.finalize(assignment.ticket, result.digest, result.executionCount),
    ).toEqual(refused)
    expect((await tickets(s))[0]?.state).toBe("live")
    await nothingAccepted()
  })

  it("is refused when the key was revoked", async () => {
    const worker = await TestWorker.make(s, "a")
    await s.addJob("job-1")
    const assignment = await worker.assignment()
    const result = worker.result(assignment)
    await s.cli("revoke", worker.workerId)

    const refused = { status: 403, body: { _tag: "RequestRefused", reason: "revoked-key" } }
    expect(await worker.poll()).toEqual(refused)
    expect(await worker.submit(assignment.ticket, result)).toEqual(refused)
    await nothingAccepted()
  })

  it("is refused as expired when submitted after its lease ran out", async () => {
    const worker = await TestWorker.make(s, "a")
    const jobId = await s.addJob("job-1")
    const assignment = await worker.assignment()
    const result = worker.result(assignment)
    await new Promise((r) => setTimeout(r, (ACCEPT_SECONDS + 2) * 1000))

    const expired = { status: 409, body: { _tag: "TicketNotLive", reason: "expired" } }
    expect(await worker.upload(assignment.ticket, result.digest, result.bytes.length)).toEqual(
      expired,
    )
    expect(await worker.finalize(assignment.ticket, result.digest, result.executionCount)).toEqual(
      expired,
    )
    expect(await receipts(s)).toEqual([])
    await nothingAccepted()
    await requeued(worker, jobId, assignment.ticket.ticketId)
  })

  it("is refused as expired when the lease lapses after a valid upload, and the job is leased again", async () => {
    const worker = await TestWorker.make(s, "a")
    const jobId = await s.addJob("job-1")
    const assignment = await worker.assignment()
    const result = worker.result(assignment)
    expect((await worker.heartbeat(assignment.ticket)).status).toBe(200)
    const slot = await worker.upload(assignment.ticket, result.digest, result.bytes.length)
    expect(slot.status).toBe(200)
    const put = await fetch((slot.body as { url: string }).url, {
      method: "PUT",
      body: result.bytes,
    })
    expect(put.ok).toBe(true)
    await new Promise((r) => setTimeout(r, (LEASE_SECONDS + 2) * 1000))

    expect(await worker.finalize(assignment.ticket, result.digest, result.executionCount)).toEqual({
      status: 409,
      body: { _tag: "TicketNotLive", reason: "expired" },
    })
    expect(await receipts(s)).toEqual([])
    await nothingAccepted()
    await requeued(worker, jobId, assignment.ticket.ticketId)
  })

  it("refuses a different result on a used ticket as ended, straight to finalize", async () => {
    const worker = await TestWorker.make(s, "a")
    await s.addJob("job-1")
    const assignment = await worker.assignment()
    const result = worker.result(assignment)
    acceptedReceipt(await worker.submit(assignment.ticket, result))

    const other = digestOf("another result")
    expect(await worker.finalize(assignment.ticket, other, result.executionCount)).toEqual({
      status: 409,
      body: { _tag: "TicketNotLive", reason: "ended" },
    })
    expect((await receipts(s)).filter((r) => r.verdict === "accepted")).toHaveLength(1)
  })

  // SPEC §6.8 (m0): repeating finalize for the same ticket and result returns the receipt
  // already issued and records nothing. Fails until the coordinator implements that.
  it("answers an identical finalize with the same receipt and records nothing new", async () => {
    const worker = await TestWorker.make(s, "a")
    const jobId = await s.addJob("job-1")
    const assignment = await worker.assignment()
    const result = worker.result(assignment)
    const first = acceptedReceipt(await worker.submit(assignment.ticket, result))
    const before = {
      receipts: (await receipts(s)).length,
      executions: await executionCount(s),
      log: (await logEntries(s)).length,
      usage: (await usage(s, jobId)).length,
    }

    const again = await worker.finalize(assignment.ticket, result.digest, result.executionCount)
    expect(again.status).toBe(200)
    expect(receiptOf(again)).toEqual(first)
    expect({
      receipts: (await receipts(s)).length,
      executions: await executionCount(s),
      log: (await logEntries(s)).length,
      usage: (await usage(s, jobId)).length,
    }).toEqual(before)
  })

  it("is refused when another key claims an enrolled worker's key id", async () => {
    const real = await TestWorker.make(s, "a")
    const attacker = (await TestWorker.make(s, "b", false)).impersonate(real)
    await s.addJob("job-1")
    const assignment = await real.assignment()
    const result = real.result(assignment)

    const refused = { status: 403, body: { _tag: "RequestRefused", reason: "bad-signature" } }
    expect(await attacker.poll()).toEqual(refused)
    expect(
      await attacker.finalize(assignment.ticket, result.digest, result.executionCount),
    ).toEqual(refused)
    expect((await tickets(s)).map((t) => t.state)).toEqual(["live"])
    await nothingAccepted()
  })
})
