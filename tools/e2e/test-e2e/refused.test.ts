/** SPEC §5.3: what the coordinator refuses (checks 1-2: error, no receipt) or rejects (3-9: receipt). */
import { digestOf, verifyObject } from "@schwartz/contracts"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ACCEPT_SECONDS, type Scenario, startScenario } from "../src/harness.ts"
import { executionCount, grades, receipts, tickets } from "../src/queries.ts"
import { receiptOf, TestWorker } from "../src/worker-api.ts"

let s: Scenario
let close: (() => Promise<void>) | undefined

beforeEach(async () => {
  ;({ scenario: s, close } = await startScenario())
})
afterEach(() => close?.())

/** Nothing was accepted, nothing was graded. */
const nothingAccepted = async () => {
  expect((await receipts(s)).filter((r) => r.verdict === "accepted")).toEqual([])
  expect(await executionCount(s)).toBe(0)
  expect(await grades(s)).toEqual([])
}

describe("a result that must not be accepted", () => {
  it("is rejected at check body when the uploaded bytes differ from the signed digest", async () => {
    const worker = await TestWorker.make(s, "a")
    await s.addJob("job-1")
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
    await nothingAccepted()
  })

  it("is refused as ended when its ticket was already used", async () => {
    const worker = await TestWorker.make(s, "a")
    await s.addJob("job-1")
    const assignment = await worker.assignment()
    const result = worker.result(assignment)
    expect(receiptOf(await worker.submit(assignment.ticket, result)).verdict).toBe("accepted")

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
    expect(receiptOf(await worker.submit(first.ticket, old)).verdict).toBe("accepted")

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
    await s.addJob("job-1")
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
  })
})
