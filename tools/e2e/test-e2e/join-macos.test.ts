/**
 * M2: docs/JOIN.md for a Mac, up to `doctor`: the install runs on a copy of the repository with a
 * temporary HOME, so nothing of the real installation is touched. Skipped elsewhere.
 */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it } from "vitest"
import { spawnCommand } from "../src/harness.ts"
import { guideBlock } from "../src/join-guide.ts"

let scratch: string
beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "schwartz-mac-"))
})
afterAll(() => rm(scratch, { recursive: true, force: true }))

it.skipIf(process.platform !== "darwin")(
  "installs with a temporary HOME and doctor runs",
  async () => {
    const home = join(scratch, "home")
    const env = { ...process.env, HOME: home, PATH: `${home}/.local/bin:${process.env["PATH"]}` }
    const sh = (command: string, cwd: string) =>
      spawnCommand("sh", ["-c", `cd '${cwd}' && ${command}`], env)
    const copy = spawnCommand(
      "sh",
      ["-c", `mkdir -p '${home}' && git archive --prefix=schwartz/ HEAD | tar -x -C '${scratch}'`],
      env,
    )
    expect(await copy.exited).toBe(0)

    const [clone, ...install] = await guideBlock("Install")
    expect(clone).toMatch(/^git clone https:\/\/\S+\/schwartz(\.git)?$/)
    const installed = sh(install.join("\n"), scratch)
    const code = await installed.exited
    expect(installed.stderr(), "install").toContain("Installed ")
    expect(code).toBe(0)

    const [check] = await guideBlock("Check")
    const doctor = sh(check ?? "", scratch)
    await doctor.exited
    // Nothing joined yet: every line is ok or a note, and the machine could join.
    expect(doctor.stdout(), doctor.stderr()).toContain('"passed":true')
  },
  900_000,
)
