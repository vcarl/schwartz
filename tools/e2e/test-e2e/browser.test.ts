/** M2: the join as a stranger does it, in a real browser with a virtual passkey (SPEC §4.3, §8.1). */
import { afterAll, beforeAll, expect, it } from "vitest"
import {
  joinMachine,
  launch,
  newPerson,
  operatorInvite,
  owner,
  signUp,
  visible,
} from "../src/browser.ts"
import { startScenario, waitFor } from "../src/harness.ts"
import { jobState, tickets } from "../src/queries.ts"

let browser: Awaited<ReturnType<typeof launch>>
beforeAll(async () => {
  browser = await launch()
})
afterAll(() => browser.close())

it("an invited stranger joins a machine, sees its jobs live, drains, resumes and revokes it", async () => {
  const { scenario: s, close } = await startScenario({ console: true })
  try {
    const boss = await owner(s, browser)
    const invite = await operatorInvite(boss)
    const alice = await newPerson(browser)
    await signUp(alice, s, invite, "alice")
    const { home, workerId } = await joinMachine(s, alice, "alice-1")

    // Both pages are already open on their lists: nothing below reloads them.
    await alice.page.getByRole("link", { name: "Jobs" }).click()
    await boss.page.getByRole("link", { name: "Receipts" }).click()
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

    // Drain: it takes no new job until resumed.
    await alice.page.getByRole("link", { name: "Machines" }).click()
    await alice.page.getByRole("button", { name: `Drain worker ${workerId}` }).click()
    await visible(
      alice.page
        .getByRole("row", { name: new RegExp(workerId) })
        .getByRole("cell", { name: "drained" }),
    )
    const second = await s.addJob("job-2")
    await new Promise((r) => setTimeout(r, 5_000))
    expect(await jobState(s, second)).toMatchObject({ state: "queued", attempts: 0 })
    await alice.page.getByRole("button", { name: `Resume worker ${workerId}` }).click()
    await waitFor("the second job", async () => (await jobState(s, second)).state === "accepted")
    expect(await tickets(s)).toHaveLength(2)

    // Revoke: the passkey confirms, and the worker is refused from then on.
    await alice.page.getByRole("button", { name: `Revoke worker ${workerId}` }).click()
    await alice.page.getByRole("button", { name: "Revoke it" }).click()
    await visible(
      alice.page
        .getByRole("row", { name: new RegExp(workerId) })
        .getByRole("cell", { name: "revoked" }),
    )
    await waitFor("the worker to be refused", async () => /RequestRefused/.test(worker.stderr()))
  } finally {
    await close()
  }
})
