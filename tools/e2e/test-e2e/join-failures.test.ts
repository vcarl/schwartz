/** M2: what must fail in the join, as a stranger would try it (SPEC §4.2, §4.3, §8.1). */
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import {
  addMachine,
  joinMachine,
  launch,
  newPerson,
  operatorInvite,
  owner,
  type Person,
  signUp,
  visible,
  wordsPrinted,
} from "../src/browser.ts"
import { type Scenario, startScenario, waitFor } from "../src/harness.ts"
import { workerRows } from "../src/queries.ts"
import { shot } from "../src/review.ts"

let browser: Awaited<ReturnType<typeof launch>>
let s: Scenario
let close: (() => Promise<void>) | undefined
let boss: Person
const people: Array<Person> = []

beforeAll(async () => {
  browser = await launch()
})
afterAll(() => browser.close())
beforeEach(async () => {
  ;({ scenario: s, close } = await startScenario({ console: true }))
  boss = await owner(s, browser)
  people.push(boss)
})
afterEach(async () => {
  for (const p of people.splice(0)) await p.context.close()
  await close?.()
})

/// An operator signed up from a fresh invite the owner made on the Owner page.
const operator = async (handle: string) => {
  const person = await newPerson(browser)
  people.push(person)
  await signUp(person, s, await operatorInvite(boss), handle)
  return person
}

const api = (person: Person, method: "GET" | "POST", path: string) =>
  person.context.request.fetch(`${s.origin}/v1/console/${path}`, {
    method,
    headers: { origin: s.origin },
  })

describe("access", () => {
  it("an operator cannot open owner pages or another operator's machine", async () => {
    const alice = await operator("alice")
    const bob = await operator("bob")
    const { workerId } = await joinMachine(s, alice, "alice-1")

    // The page does not offer the Owner page, and the address leads back to Machines.
    expect(await alice.page.getByRole("link", { name: "Owner" }).count()).toBe(0)
    await alice.page.goto(`${s.origin}/#/owner`)
    await visible(alice.page.getByRole("heading", { name: "Machines", level: 1 }))
    expect(await alice.page.getByRole("heading", { name: "Owner", level: 1 }).count()).toBe(0)
    // The server refuses what the page does not offer.
    expect((await api(alice, "GET", "usage")).status()).toBe(403)
    expect((await api(alice, "POST", "invites")).status()).toBe(403)

    // Bob sees nothing of Alice's machine, and cannot act on it.
    await bob.page.getByRole("link", { name: "Machines" }).click()
    await visible(bob.page.getByText("No machine has joined yet."))
    expect(await (await api(bob, "GET", "workers")).json()).toEqual([])
    expect((await api(bob, "POST", `workers/${workerId}/drain`)).status()).toBe(404)
    expect((await api(bob, "POST", `workers/${workerId}/revoke/options`)).status()).toBe(404)
    expect((await workerRows(s)).map((w) => w.revokedAt)).toEqual([null])
  })

  it("an invite works once", async () => {
    const invite = await operatorInvite(boss)
    await signUp(await operator2(), s, invite, "alice")
    const second = await newPerson(browser)
    people.push(second)
    await second.page.goto(`${s.origin}/#/sign-up/${invite}`)
    await second.page.getByLabel("Handle").fill("mallory")
    await second.page.getByRole("button", { name: "Create account with passkey" }).click()
    const alert = second.page.getByRole("alert")
    await visible(alert)
    expect(await alert.textContent()).toMatch(/not valid/)
    expect(await second.page.getByRole("heading", { name: "Machines" }).count()).toBe(0)
  })
})

const operator2 = async () => {
  const person = await newPerson(browser)
  people.push(person)
  return person
}

describe("pairing", () => {
  it("a machine confirmed after its token expired is refused, and nothing joins", async () => {
    const alice = await operator("alice")
    const home = await s.joinHome("late")
    const proc = home.shell(await addMachine(alice))
    await wordsPrinted(proc)
    await visible(alice.page.getByRole("button", { name: /^Confirm machine / }))
    await s.query(
      SqlClient.SqlClient.pipe(
        Effect.flatMap((q) => q`UPDATE enrollments SET expires_at = now() - interval '1 second'`),
      ),
    )

    // The page moves the machine to "Ended" by itself, with no Confirm button.
    await visible(alice.page.getByRole("region", { name: "Ended machine expired" }))
    expect(await alice.page.getByRole("button", { name: /^Confirm machine / }).count()).toBe(0)
    // A confirm that arrives anyway is refused for the same reason.
    const [row] = (await s.query(
      SqlClient.SqlClient.pipe(Effect.flatMap((q) => q`SELECT id FROM enrollments`)),
    )) as Array<{ id: string }>
    const id = row?.id
    const late = await api(alice, "POST", `enrollments/${id}/confirm/options`)
    expect(late.status()).toBe(409)
    expect(await late.json()).toMatchObject({ _tag: "Conflict", reason: "expired" })
    expect(await proc.exited).toBe(1)
    expect(proc.stderr()).toContain("Nobody confirmed the words within 10 minutes")
    expect(await workerRows(s)).toEqual([])
  })

  it("a second machine using the token voids the enrollment, and the first learns why", async () => {
    const alice = await operator("alice")
    const command = await addMachine(alice)
    const real = (await s.joinHome("real")).shell(command)
    const realWords = await wordsPrinted(real)
    await visible(alice.page.getByRole("button", { name: /^Confirm machine / }))

    // Someone who saw the command runs it on their own machine: their words differ.
    const thief = (await s.joinHome("thief")).shell(command)
    expect(await thief.exited).toBe(1)
    expect(thief.stderr()).toContain("does not accept this token")
    expect(thief.stderr()).not.toContain(realWords.join("  "))

    // The pending machine becomes an ended one by itself, with a warning; confirming is impossible.
    const ended = alice.page.getByRole("region", { name: "Ended machine token-reused" })
    await visible(ended)
    expect(await ended.getByRole("alert").textContent()).toMatch(/^\s*Warning:/)
    await shot(alice.page, "7-warning-used-command")
    expect(await alice.page.getByRole("button", { name: /^Confirm machine / }).count()).toBe(0)
    expect(await real.exited).toBe(1)
    expect(real.stderr()).toContain("Someone sent a second request with this token")
    await waitFor("no worker", async () => (await workerRows(s)).length === 0)
  })
})
