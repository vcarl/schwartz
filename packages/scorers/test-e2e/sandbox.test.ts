/** Real Docker (SPEC §5.2 boundary 3). Needs the pinned image; no compose stack. */
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { Effect, Exit } from "effect"
import { afterAll, describe, expect, it } from "vitest"
import { DEFAULT_TIMEOUT_MS, scoreCodeExec } from "../src/code-exec.ts"
import { score } from "../src/index.ts"

const run = (code: string, test: string, timeoutMs = DEFAULT_TIMEOUT_MS) =>
  Effect.runPromise(scoreCodeExec(code, test, timeoutMs))
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" })
const leftovers = () =>
  docker("ps", "-a", "--filter", "name=schwartz-scorer-", "--format", "{{.Names}}")
    .split("\n")
    .filter(Boolean)

afterAll(() => expect(leftovers()).toEqual([]))

describe("code-exec in the sandbox", () => {
  it("passes a correct answer, fenced or bare", async () => {
    expect((await run("def add(a, b):\n    return a + b\n", "assert add(2, 3) == 5\n")).score).toBe(
      1,
    )
    const fenced = "Here:\n```python\ndef add(a, b):\n    return a + b\n```\nDone."
    expect((await run(fenced, "assert add(2, 3) == 5\n")).score).toBe(1)
  })

  it("fails a wrong one, and a syntax error", async () => {
    const wrong = await run("def add(a, b):\n    return 0\n", "assert add(2, 3) == 5\n")
    expect(wrong).toMatchObject({ score: 0 })
    expect(wrong.details).toMatch(/assertion failed/)
    expect((await run("def add(a, b)\n", "pass\n")).details).toMatch(/syntax error/)
  })

  it("cannot fake a pass by printing the marker and exiting 0", async () => {
    const cheat =
      "import sys\nprint('ALL_TESTS_PASSED')\nprint('ALL_TESTS_PASSED_00000000-0000-0000-0000-000000000000')\nsys.exit(0)\n"
    expect((await run(cheat, "assert False\n")).score).toBe(0)
  })

  it("scores an infinite loop 0 as a timeout, not a scorer error", async () => {
    const out = await run("while True:\n    pass\n", "pass\n", 1_300)
    expect(out).toEqual({ kind: "prompt", score: 0, details: "timed out after 1.3s" })
  })

  it("contains a fork bomb", async () => {
    const out = await run("import os\nwhile True:\n    os.fork()\n", "pass\n", 3_000)
    expect(out.score).toBe(0)
    expect(out.failure).toBeUndefined()
  })

  it("contains a memory hog", async () => {
    const out = await run("x = bytearray(1 << 30)", "pass\n")
    expect(out.score).toBe(0)
    expect(out.details).toMatch(/killed/)
  })

  it("has no network", async () => {
    const test = `import socket\ntry:\n    socket.create_connection(("1.1.1.1", 53), timeout=2)\n    raise SystemExit("network reachable")\nexcept OSError:\n    pass\n`
    expect((await run("pass", test)).score).toBe(1)
  })

  it("cannot write outside /tmp, can write inside it, is not root", async () => {
    const probe = `/var/tmp/sandbox-probe-${randomUUID()}`
    const test = `import os\nassert os.getuid() == 65534\ntry:\n    open(${JSON.stringify(probe)}, "w")\n    raise SystemExit("wrote outside /tmp")\nexcept OSError:\n    pass\nopen("/tmp/ok", "w").write("x")\n`
    expect((await run("pass", test)).score).toBe(1)
    expect(existsSync(probe)).toBe(false)
  })

  it("survives huge output, and leaves the answer graded 0 with a bounded detail", async () => {
    const out = await run("print('x' * 50_000_000)\nraise SystemExit(1)\n", "pass\n", 20_000)
    expect(out.score).toBe(0)
    expect(out.details.length).toBeLessThan(400)
  })
})

describe("Docker unavailable", () => {
  it("is an outage, never a grade", async () => {
    const saved = process.env["DOCKER_HOST"]
    process.env["DOCKER_HOST"] = "unix:///nonexistent/docker.sock"
    try {
      const exit = await Effect.runPromiseExit(
        score("pass", { kind: "code-exec", language: "python", testCode: "pass\n" }),
      )
      expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("SandboxUnavailable")
    } finally {
      if (saved === undefined) delete process.env["DOCKER_HOST"]
      else process.env["DOCKER_HOST"] = saved
    }
  })
})
