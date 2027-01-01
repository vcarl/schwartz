/**
 * M2: docs/JOIN.md for a Mac: install, `doctor`, and an update from the node, with the real llama.cpp
 * build but no model. HOME is a temporary directory. launchd does not care about that: it has one list of
 * services for each user, so the real `launchctl` is never on the PATH here. A stand-in knows no service,
 * and any other question to it fails the test.
 * Skipped elsewhere.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { workerIdOf } from "@schwartz/contracts"
import { afterAll, beforeAll, expect, it } from "vitest"
import { type Scenario, spawnCommand, startScenario, waitFor } from "../src/harness.ts"
import {
  guideBlock,
  nextVersion,
  ownersCopy,
  publishUpdate,
  supportedBuilds,
} from "../src/join-guide.ts"
import { updateStatus } from "../src/queries.ts"

const isMac = process.platform === "darwin"
let scratch: string
let s: Scenario
let close: (() => Promise<void>) | undefined
beforeAll(async () => {
  if (!isMac) return
  scratch = await mkdtemp(join(tmpdir(), "schwartz-mac-"))
  ;({ scenario: s, close } = await startScenario())
})
afterAll(async () => {
  await close?.()
  if (isMac) await rm(scratch, { recursive: true, force: true })
})

it.skipIf(!isMac)(
  "installs with a temporary HOME, doctor runs, and an approved update is installed",
  async () => {
    const home = join(scratch, "home")
    await mkdir(home)
    const key = s.releaseKey.file
    const copy = await ownersCopy(join(scratch, "copy"))
    const node = await s.hostCode(copy)
    const { installLine } = await publishUpdate(copy, key, node)
    const [stands, asked] = [join(scratch, "stand-ins"), join(scratch, "launchctl-asked")]
    await mkdir(stands)
    await writeFile(asked, "")
    await writeFile(
      join(stands, "launchctl"),
      `#!/bin/sh\n[ "$1" != print ] || exit 113\necho "$*" >> '${asked}'\necho "launchctl $*: not in a test" >&2\nexit 1\n`,
      { mode: 0o755 },
    )
    const env = {
      HOME: home,
      PATH: `${stands}:${home}/.local/bin:${process.env["PATH"]}`,
      COORDINATOR_URL: s.coordinatorUrl,
      COORDINATOR_PUBLIC_KEY: s.coordinatorPublicKey,
      POLL_SECONDS: "1",
      UPDATE_SECONDS: "1",
    }
    const sh = (command: string, extra: NodeJS.ProcessEnv = {}) =>
      spawnCommand("sh", ["-c", `cd '${scratch}' && ${command}`], { ...env, ...extra })
    const ok = async (command: string) => {
      const proc = sh(command)
      expect(await proc.exited, proc.stderr()).toBe(0)
      return proc
    }

    // Before anything else runs: what follows finds the stand-in.
    expect((await ok("command -v launchctl")).stdout()).toBe(`${join(stands, "launchctl")}\n`)
    const installed = await ok(installLine)
    expect(installed.stderr(), "install").toContain("Installed ")

    const init = await ok("schwartz-worker init")
    const { machineKeyId } = JSON.parse(init.stdout()) as { machineKeyId: string }
    await s.enroll(JSON.parse(init.stdout()), "mac")
    const doctor = await ok("schwartz-worker doctor --json")
    expect(doctor.stdout(), doctor.stderr()).toContain('"passed":true')
    const digest = /build ([0-9a-f]{64})/.exec(doctor.stderr())?.[1]
    expect(await supportedBuilds()).toContain(digest)

    // The key came with the line, so nobody has to name it.
    const update = await publishUpdate(await nextVersion(copy), key, node)
    // Nothing confines an update here, so each one is approved (SPEC §4.16).
    const automatic = sh("schwartz-worker update mode automatic")
    expect(await automatic.exited).toBe(1)
    expect(automatic.stderr()).toContain("A Mac has no automatic mode")
    await ok("schwartz-worker update show")
    await ok(`schwartz-worker update approve ${update.id.slice(0, 12)}`)
    // As launchd starts it: by its path, with little on the PATH.
    const start = () =>
      sh(`exec '${home}/.local/bin/schwartz-worker' run`, {
        PATH: `${stands}:/usr/bin:/bin:/usr/sbin:/sbin`,
      })
    const worker = start()
    try {
      await waitFor(
        "the update to run",
        async () => {
          const status = await updateStatus(s, workerIdOf(machineKeyId))
          if (status?.state === "failed") throw new Error("the update failed")
          return status?.commit === update.commit && status.state === "current"
        },
        600,
      ).catch((e) => {
        throw new Error(`${e.message}\n${worker.stderr()}`)
      })
    } finally {
      worker.child.kill("SIGTERM")
      await worker.exited
    }
    expect(await readFile(join(home, ".local/bin/schwartz-worker"), "utf8")).toContain(
      `commit='${update.commit}'`,
    )

    // Leave. No service was made, as that would be one of whoever runs this test.
    const [leave] = await guideBlock("Pause, stop, leave")
    const left = await ok(`echo yes | ${leave}`)
    expect(left.stderr()).toContain("Deleted the worker, this machine's identity")
    expect(await readdir(join(home, ".local/share"))).toEqual([])
    expect(await readFile(asked, "utf8")).toBe("")
  },
  900_000,
)
