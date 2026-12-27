/** `pnpm smoke` against the stand-in: no model runs. The guard is shown with canned process lists. */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { installStandIn } from "@schwartz/worker-core/testing"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { refusal, runSmoke } from "../src/smoke-run.ts"

const allowed = { SCHWARTZ_ALLOW_MODEL_RUN: "1" }

describe("the guard", () => {
  it("refuses without SCHWARTZ_ALLOW_MODEL_RUN=1", () => {
    expect(refusal({}, [])).toMatch(/SCHWARTZ_ALLOW_MODEL_RUN=1/)
    expect(refusal({ SCHWARTZ_ALLOW_MODEL_RUN: "yes" }, [])).toMatch(/SCHWARTZ_ALLOW_MODEL_RUN=1/)
  })

  it.each([
    ["a llama-server", "93841 llama-server -m /models/x.gguf --host 127.0.0.1"],
    ["an oMLX server", "1047 omlx-server"],
    ["a `main.ts run` process", "5 node /w/apps/worker/src/main.ts run"],
  ])("refuses while %s is running, and names it", (name, line) => {
    const why = refusal(allowed, ["1 /sbin/launchd", line])
    expect(why).toContain(name)
    expect(why).toContain(line)
  })

  it("lets an idle machine through", () => {
    expect(
      refusal(allowed, ["1 /sbin/launchd", "2 node apps/worker/src/main.ts init"]),
    ).toBeUndefined()
  })
})

describe("the script, on the stand-in", () => {
  let scratch: string
  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), "schwartz-smoke-"))
  })
  afterEach(() => rm(scratch, { recursive: true, force: true }))

  it("crashes after two executions, resumes the same ticket and prints the report", async () => {
    const kit = await installStandIn(scratch)
    let output = ""
    const problems = await runSmoke({
      gguf: kit.weightsFile,
      runtimeDir: kit.env.RUNTIME_DIR,
      env: allowed,
      processList: async () => [],
      workerEnv: { LLAMA_SERVER: kit.env.LLAMA_SERVER },
      leaseSeconds: 15,
      out: (text) => {
        output += text
      },
    })
    expect(problems).toEqual([])
    for (const title of ["tickets", "receipt", "grades", "usage", "timing", "completionTokens"])
      expect(output).toContain(title)
    expect(output).toContain('"attempt": 1')
    expect(output).toContain('"runtimeProcessesLeft": 0')
    expect(output).toContain('"verdict": "accepted"')
  })

  it("refuses to start without the flag", async () => {
    await expect(
      runSmoke({
        gguf: "/nowhere.gguf",
        runtimeDir: "/nowhere",
        env: {},
        processList: async () => [],
        out: () => undefined,
      }),
    ).rejects.toThrow(/SCHWARTZ_ALLOW_MODEL_RUN=1/)
  })
})
