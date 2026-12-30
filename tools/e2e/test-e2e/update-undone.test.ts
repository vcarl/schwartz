/** Worker updates that are undone or given up (SPEC §5.8), in automatic mode, which starts them at once. */
import { existsSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { waitFor } from "../src/harness.ts"
import {
  accepted,
  automatic,
  INSTALL,
  newKey,
  publish,
  repository,
  s,
  snapshot,
} from "./update-support.ts"

describe("automatic mode", () => {
  it.each([
    ["fails", "exit 1"],
    ["hangs", "trap '' TERM; while :; do sleep 1; done"],
    ["cannot be built", null],
  ])("undoes an update that %s, with the files it changed", async (how, end) => {
    const repo = await repository(`broken-${how.split(" ")[0]}`)
    const dave = await automatic(`dave-${how.split(" ")[0]}`, repo)
    await mkdir(join(dave.home, "weights"))
    await writeFile(join(dave.home, "weights/abc"), "weights")
    const before = await snapshot(dave.home)
    await repo.commit(
      "broken",
      end === null
        ? { "apps/worker/install.sh": "echo broken >&2; exit 1\n" }
        : {
            "flavor.sh": `if [ "$*" = "run --trial" ]; then
  echo changed > "$WORKER_HOME/machine-key.pem"; echo new > "$WORKER_HOME/added"
  ${end}
fi
`,
          },
    )
    await publish(repo, dave.key)
    // Only for the one that hangs: any other may need longer on a slow machine.
    const service = dave.service(how === "hangs" ? { TRIAL_SECONDS: "3" } : {})
    await dave.reaches("failed", repo.first)
    expect(await snapshot(dave.home)).toEqual(before)
    // It works on, and does not try again by itself.
    await accepted(await s.addJob(`after-${how}`))
    await dave.asksAgain()
    expect(service.log().split("Installing update").length - 1).toBe(1)
    if (how === "hangs") {
      await service.stop()
      dave.service()
    }

    // The owner's next one is taken.
    await repo.commit("repaired", { "flavor.sh": "", "apps/worker/install.sh": INSTALL })
    const repaired = await publish(repo, dave.key)
    await dave.reaches("current", repaired.commit)
  })

  it.each([
    ["build", "mode"],
    ["trial", "mode"],
    ["build", "trust"],
    ["trial", "trust"],
  ])(
    "gives up an installation when, during its %s, the operator changes the %s",
    async (when, what) => {
      const repo = await repository(`gives-up-${when}-${what}`)
      const wendy = await automatic(`wendy-${when}-${what}`, repo)
      const next = await newKey(`gives-up-${when}-${what}`)
      const wait = `touch "$TEST_DATA/there"; while [ ! -e "$TEST_DATA/go" ]; do sleep 1; done\n`
      await repo.commit(
        "second",
        when === "build"
          ? { "apps/worker/install.sh": `${INSTALL}${wait}` }
          : { "flavor.sh": `if [ "$*" = "run --trial" ]; then\n${wait}fi\n` },
      )
      const service = wendy.service()
      await publish(repo, s.releaseKey)
      await waitFor(`the ${when}`, async () => existsSync(join(wendy.data, "there")))
      await wendy.ok(
        "update",
        ...(what === "mode" ? ["mode", "approve"] : ["trust", next.releaseKey]),
      )
      await writeFile(join(wendy.data, "go"), "")
      await waitFor("it to be given up", async () => service.log().includes("is not installed"))
      await wendy.reaches(what === "mode" ? "waiting" : "refused", repo.first)
      expect(service.log()).not.toContain("Updated to commit")
      // Nothing of the old key counts under the new one.
      if (what === "trust")
        expect(existsSync(join(wendy.data, "update", next.releaseKey, "newest"))).toBe(false)
    },
  )
})
