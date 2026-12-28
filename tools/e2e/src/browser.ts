/** A person's browser: Chromium with a virtual passkey, and the console pages it opens. */

import { join } from "node:path"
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
import { caption, linger, reviewDir, shot } from "./review.ts"

/** `CHROMIUM` names an installed browser; otherwise Playwright's own download is used. */
export const launch = (): Promise<Browser> =>
  chromium.launch(process.env["CHROMIUM"] ? { executablePath: process.env["CHROMIUM"] } : {})

/** Waits for the element to be on the page: playwright-core ships no assertions. */
export const visible = (locator: Locator, timeout = 60_000) =>
  locator.first().waitFor({ state: "visible", timeout })

export interface Person {
  readonly context: BrowserContext
  readonly page: Page
  /** Set when this person's window is recorded: the file names, under `REVIEW_DIR`. */
  readonly recording?: { readonly video: string; readonly trace: string }
}

/** A recorded window is 1280x800, the size a person watches at. */
const WINDOW = { width: 1280, height: 800 }

/**
 * A fresh browser profile whose authenticator holds the passkeys this person creates. With
 * `REVIEW_DIR` set, `record` also records the window as a video and a trace, and every window
 * takes sharp screenshots; a missing ffmpeg skips the video, with a message.
 */
export const newPerson = async (
  browser: Browser,
  record?: { video: string; trace: string },
): Promise<Person> => {
  const options = reviewDir === undefined ? {} : { viewport: WINDOW, deviceScaleFactor: 2 }
  let recording = record !== undefined && reviewDir !== undefined ? record : undefined
  let context: BrowserContext
  try {
    context = await browser.newContext({
      ...options,
      ...(recording === undefined
        ? {}
        : { recordVideo: { dir: join(reviewDir ?? "", "videos-raw"), size: WINDOW } }),
    })
  } catch (e) {
    if (recording === undefined) throw e
    process.stderr.write(
      `No video: ${e instanceof Error ? e.message.split("\n")[0] : e}\nInstall it with: pnpm --filter @schwartz/tool-e2e exec playwright-core install ffmpeg\n`,
    )
    context = await browser.newContext(options)
    recording = { ...recording, video: "" }
  }
  const page = await context.newPage()
  if (recording !== undefined) await context.tracing.start({ screenshots: true, snapshots: true })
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
  return recording === undefined ? { context, page } : { context, page, recording }
}

/** Closes the window, and saves its video and trace when it was recorded. */
export const finish = async ({ context, page, recording }: Person) => {
  if (recording === undefined || reviewDir === undefined) return context.close()
  await context.tracing.stop({ path: join(reviewDir, "traces", `${recording.trace}.trace.zip`) })
  const video = page.video()
  await context.close()
  if (video !== null && recording.video !== "") {
    await video.saveAs(join(reviewDir, "videos", recording.video))
    await video.delete()
  }
}

/** Opens the invite link and creates the account. */
export const signUp = async (
  { page }: Person,
  s: Scenario,
  invite: string,
  handle: string,
  screenshot?: string,
) => {
  await page.goto(`${s.origin}/#/sign-up/${invite}`)
  await page.getByLabel("Handle").fill(handle)
  if (screenshot !== undefined) {
    await caption(page, `${handle} opens the invite link and chooses a handle`)
    await shot(page, screenshot)
    await linger(page)
  }
  await page.getByRole("button", { name: "Create account with passkey" }).click()
  await visible(page.getByRole("heading", { name: "Machines", level: 1 }))
}

export const owner = async (
  s: Scenario,
  browser: Browser,
  handle = "owner-one",
  record?: { video: string; trace: string },
) => {
  const person = await newPerson(browser, record)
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
  await caption(
    page,
    "The console shows one command, good once. The operator pastes it on the machine",
  )
  await linger(page, 2500)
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
  { shots = false } = {},
): Promise<{ home: JoinedHome; workerId: string; proc: Proc }> => {
  const { page } = person
  const home = await s.joinHome(name)
  const proc = home.shell(await addMachine(person))
  const printed = await wordsPrinted(proc)
  await visible(page.getByRole("list", { name: "Fingerprint words" }))
  expect(await wordsShown(person)).toEqual(printed)
  await caption(
    page,
    `The machine printed: ${printed.join("  ")}. The same six words, in the same order`,
  )
  if (shots) {
    await shot(page, "2-six-words")
    await shot(page, "3-six-words-dark", { dark: true })
  }
  await linger(page, 3500)
  await page.getByRole("button", { name: /^Confirm machine / }).click()
  expect(await proc.exited).toBe(0)
  const { workerId } = JSON.parse(proc.stdout().trim().split("\n").at(-1) ?? "{}") as {
    workerId: string
  }
  await visible(page.getByRole("row", { name: new RegExp(workerId) }))
  await caption(page, `Confirmed with the passkey: the machine is worker ${workerId}`)
  if (shots) {
    await shot(page, "4-machine-list")
    await shot(page, "5-machine-list-dark", { dark: true })
  }
  await linger(page, 2500)
  return { home, workerId, proc }
}
