/** A person's browser: Chromium with a virtual passkey, and the console pages it opens. */
import {
  type Browser,
  type BrowserContext,
  chromium,
  type Locator,
  type Page,
} from "playwright-core"
import { expect } from "vitest"
import type { JoinedHome, Proc, Scenario } from "./harness.ts"
import { waitFor } from "./harness.ts"

/** `CHROMIUM` names an installed browser; otherwise Playwright's own download is used. */
export const launch = (): Promise<Browser> =>
  chromium.launch(process.env["CHROMIUM"] ? { executablePath: process.env["CHROMIUM"] } : {})

/** Waits for the element to be on the page: playwright-core ships no assertions. */
export const visible = (locator: Locator, timeout = 60_000) =>
  locator.first().waitFor({ state: "visible", timeout })

export interface Person {
  readonly context: BrowserContext
  readonly page: Page
}

/** A fresh browser profile whose authenticator holds the passkeys this person creates. */
export const newPerson = async (browser: Browser): Promise<Person> => {
  const context = await browser.newContext()
  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)
  await cdp.send("WebAuthn.enable")
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
  return { context, page }
}

/** Opens the invite link and creates the account. */
export const signUp = async ({ page }: Person, s: Scenario, invite: string, handle: string) => {
  await page.goto(`${s.origin}/#/sign-up/${invite}`)
  await page.getByLabel("Handle").fill(handle)
  await page.getByRole("button", { name: "Create account with passkey" }).click()
  await visible(page.getByRole("heading", { name: "Machines", level: 1 }))
}

export const owner = async (s: Scenario, browser: Browser, handle = "owner-one") => {
  const person = await newPerson(browser)
  const { token: invite } = (await s.cli("invite", "--role", "owner")) as { token: string }
  await signUp(person, s, invite, handle)
  return person
}

/** The owner's Owner page makes an operator invite; returns its link's token. */
export const operatorInvite = async ({ page }: Person): Promise<string> => {
  await page.getByRole("link", { name: "Owner" }).click()
  const field = page.getByLabel("Invite link")
  const before = (await field.count()) === 0 ? "" : await field.inputValue()
  await page.getByRole("button", { name: "Create invite" }).click()
  // A second invite replaces the first in the same field: wait for the new one.
  const link = await waitFor("the new invite link", async () => {
    const now = (await field.count()) === 0 ? "" : await field.inputValue()
    return now !== "" && now !== before && now
  })
  return link.split("/#/sign-up/")[1] ?? ""
}

/** Presses Add machine and returns the command the page shows. */
export const addMachine = async ({ page }: Person): Promise<string> => {
  await page.getByRole("link", { name: "Machines" }).click()
  await page.getByRole("button", { name: "Add machine" }).click()
  const command = page.getByLabel("Enrollment command")
  await visible(command)
  const text = await command.inputValue()
  expect(text).toMatch(/^schwartz-worker enroll /)
  return text
}

/** The six words the worker printed: its own, from its own key. */
export const wordsPrinted = (proc: Proc): Promise<Array<string>> =>
  waitFor("the worker to print its words", async () => {
    const m = /six words:\s*\n\s*\n\s*(.+)\n/.exec(proc.stderr())
    return m?.[1]?.trim().split(/\s+/)
  }).catch((e) => {
    throw new Error(
      `${e.message}\n--- worker stderr\n${proc.stderr()}\n--- stdout\n${proc.stdout()}`,
    )
  })

export const wordsShown = ({ page }: Person): Promise<Array<string>> =>
  page.getByRole("list", { name: "Fingerprint words" }).getByRole("listitem").allTextContents()

/** Runs the shown command on a new home, compares the words, confirms, and waits for enrollment. */
export const joinMachine = async (
  s: Scenario,
  person: Person,
  name: string,
): Promise<{ home: JoinedHome; workerId: string; proc: Proc }> => {
  const home = await s.joinHome(name)
  const proc = home.shell(await addMachine(person))
  const printed = await wordsPrinted(proc)
  await visible(person.page.getByRole("list", { name: "Fingerprint words" }))
  expect(await wordsShown(person)).toEqual(printed)
  await person.page.getByRole("button", { name: /^Confirm machine / }).click()
  expect(await proc.exited).toBe(0)
  const { workerId } = JSON.parse(proc.stdout().trim().split("\n").at(-1) ?? "{}") as {
    workerId: string
  }
  await visible(person.page.getByRole("row", { name: new RegExp(workerId) }))
  return { home, workerId, proc }
}
