/** M2: the join as a stranger does it, in a real browser with a virtual passkey (SPEC §4.3, §8.1). */
import { afterAll, beforeAll, expect, it } from "vitest"
import type { Person } from "../src/browser.ts"
import {
  finish,
  joinMachine,
  launch,
  newPerson,
  operatorInvite,
  owner,
  signUp,
  visible,
} from "../src/browser.ts"
import { startScenario, waitFor } from "../src/harness.ts"
import { jobState, tickets, waitForPolls } from "../src/queries.ts"
import { caption, linger, shot } from "../src/review.ts"

let browser: Awaited<ReturnType<typeof launch>>
beforeAll(async () => {
  browser = await launch()
})
afterAll(() => browser.close())

it("an invited stranger joins a machine, sees its jobs live, drains, resumes and revokes it", async () => {
  const { scenario: s, close } = await startScenario({ console: true })
  // With REVIEW_DIR set, each window is recorded: 1 is the join, 2 is the owner watching.
  let boss: Person | undefined
  let alice: Person | undefined
  try {
    boss = await owner(s, browser, "owner-one", {
      video: "2-owner-watches.webm",
      trace: "owner-watches",
    })
    await caption(boss.page, "The owner signs up and makes an invite for an operator")
    const invite = await operatorInvite(boss)
    await linger(boss.page, 2500)
    alice = await newPerson(browser, { video: "1-operator-joins.webm", trace: "operator-joins" })
    await signUp(alice, s, invite, "alice", "1-signup")
    const { home, workerId } = await joinMachine(s, alice, "alice-1", { shots: true })

    // Both pages are already open on their lists: nothing below reloads them.
    await alice.page.getByRole("link", { name: "Jobs" }).click()
    await caption(
      alice.page,
      "A job arrives: the worker takes it, and the ticket appears here live",
    )
    await boss.page.getByRole("link", { name: "Receipts" }).click()
    await caption(boss.page, "The owner watches Receipts. Nothing is reloaded")
    s.startVerifier()
    const worker = home.start()
    const first = await s.addJob("job-1")
    await visible(
      alice.page
        .getByRole("row", { name: new RegExp(workerId) })
        .getByRole("cell", { name: "accepted", exact: true }),
    )
    await visible(boss.page.getByRole("row", { name: /accepted/ }))
    expect((await jobState(s, first)).state).toBe("accepted")
    await caption(boss.page, "The receipt arrived by itself: accepted")
    await shot(boss.page, "6-receipts")
    await linger(alice.page, 2000)

    // Drain: it takes no new job until resumed.
    await alice.page.getByRole("link", { name: "Machines" }).click()
    await caption(alice.page, "Drain: the machine finishes its job and takes no new one")
    await alice.page.getByRole("button", { name: `Drain worker ${workerId}` }).click()
    await visible(
      alice.page
        .getByRole("row", { name: new RegExp(workerId) })
        .getByRole("cell", { name: "drained" }),
    )
    const second = await s.addJob("job-2")
    await waitForPolls(s, workerId)
    expect(await jobState(s, second)).toMatchObject({ state: "queued", attempts: 0 })
    // The owner is told why it waits (SPEC §8.2); the operator's page has no queue at all.
    await boss.page.getByRole("link", { name: "Jobs" }).click()
    await visible(boss.page.getByText("every worker that could take it is unavailable: 1 drained"))
    expect(await alice.page.getByText("unavailable").count()).toBe(0)
    await linger(alice.page, 1500)
    await alice.page.getByRole("button", { name: `Resume worker ${workerId}` }).click()
    await caption(alice.page, "Resumed: the waiting job runs")
    await waitFor("the second job", async () => (await jobState(s, second)).state === "accepted")
    expect(await tickets(s)).toHaveLength(2)

    // Revoke: the passkey confirms, and the worker is refused from then on.
    await caption(
      alice.page,
      "Revoke: the passkey confirms, and the machine is refused from then on",
    )
    await alice.page.getByRole("button", { name: `Revoke worker ${workerId}` }).click()
    await alice.page.getByRole("button", { name: "Revoke it" }).click()
    await visible(
      alice.page
        .getByRole("row", { name: new RegExp(workerId) })
        .getByRole("cell", { name: "revoked" }),
    )
    await waitFor("the worker to be refused", async () => /was revoked/.test(worker.stderr()))
    await linger(alice.page, 2500)
  } finally {
    for (const person of [alice, boss]) if (person !== undefined) await finish(person)
    await close()
  }
})
