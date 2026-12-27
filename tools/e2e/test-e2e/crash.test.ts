import { afterAll, beforeAll, expect, it } from "vitest"
import { type Scenario, startScenario, waitFor } from "../src/harness.ts"
import { EXECUTIONS } from "../src/job.ts"
import { jobState, tickets, usage, waitForGrades } from "../src/queries.ts"

let s: Scenario
let close: (() => Promise<void>) | undefined
beforeAll(async () => {
  ;({ scenario: s, close } = await startScenario())
})
afterAll(() => close?.())

it("a worker that crashes mid-job loses its lease; a second worker completes it as attempt 2", async () => {
  const crashing = await s.addWorker("crashing")
  const steady = await s.addWorker("steady")
  const jobId = await s.addJob("job-1")
  s.startVerifier()

  // Aborts after its first execution, leaving the ticket unfinished (SPEC §4.6).
  const first = crashing.start({ FAKE_RUNTIME_ABORT_AFTER: "1", FAKE_RUNTIME_DELAY_MS: "300" })
  expect(await first.exited).toBe("SIGABRT")
  await waitFor(
    "the first ticket to expire",
    async () => (await tickets(s))[0]?.state === "expired",
  )

  steady.start()
  await waitFor(
    "the job to be accepted",
    async () => (await jobState(s, jobId)).state === "accepted",
  )
  await waitForGrades(s, EXECUTIONS)

  const rows = await tickets(s)
  expect(rows.map((t) => [t.attempt, t.state, t.workerId])).toEqual([
    [1, "expired", crashing.id],
    [2, "accepted", steady.id],
  ])
  expect(await jobState(s, jobId)).toEqual({ state: "accepted", attempts: 2 })

  const records = await usage(s, jobId)
  expect(records.map((r) => [r.attempt, r.outcome, r.workerId, r.ticketId])).toEqual([
    [1, "expired", crashing.id, rows[0]?.ticket.ticketId],
    [2, "accepted", steady.id, rows[1]?.ticket.ticketId],
  ])
})
