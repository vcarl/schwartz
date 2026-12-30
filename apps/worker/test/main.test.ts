import { spawnSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url))

it.each(["init", "run", "doctor"])(
  "`%s` refuses a missing or unknown RUNTIME: the fake one would answer jobs with made-up text (SPEC §5.6)",
  (command) => {
    const home = mkdtempSync(join(tmpdir(), "worker-main-"))
    for (const env of [{}, { RUNTIME: "" }, { RUNTIME: "other" }]) {
      const { status, stdout, stderr } = spawnSync(process.execPath, [MAIN, command], {
        env: { PATH: process.env["PATH"], WORKER_HOME: home, ...env },
        encoding: "utf8",
      })
      expect({ status, stdout }).toEqual({ status: 1, stdout: "" })
      expect(stderr).toContain("RUNTIME must be llamacpp")
    }
  },
)
