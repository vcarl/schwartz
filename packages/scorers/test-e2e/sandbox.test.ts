/** Real Docker (SPEC §5.2 boundary 3). Needs the pinned image; no compose stack. */
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Exit } from "effect"
import { afterAll, describe, expect, it } from "vitest"
import { DEFAULT_TIMEOUT_MS, MAX_TRIES, scoreCodeExec } from "../src/code-exec.ts"
import { removeLeftovers, SANDBOX_IMAGE, score } from "../src/index.ts"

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

describe("a Docker failure is not a verdict on the answer (SPEC §5.2 boundary 3)", () => {
  const withEnv = async <A>(env: Record<string, string>, f: () => Promise<A>) => {
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]))
    Object.assign(process.env, env)
    try {
      return await f()
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  }
  const attempt = (code: string) =>
    Effect.runPromise(Effect.result(scoreCodeExec(code, "pass\n", 2_000)))

  it("retries a start that fails, and gives scorer_error only after 5 tries", async () => {
    const real = execFileSync("which", ["docker"], { encoding: "utf8" }).trim()
    const dir = mkdtempSync(join(tmpdir(), "docker-shim-"))
    writeFileSync(
      join(dir, "docker"),
      `#!/bin/sh\nif [ "$1" = start ]; then echo "shim: start refused" >&2; exit 1; fi\nexec ${real} "$@"\n`,
    )
    chmodSync(join(dir, "docker"), 0o755)
    const tried = await withEnv({ PATH: `${dir}:${process.env["PATH"]}` }, async () => {
      const out = []
      for (let i = 0; i < MAX_TRIES; i++) out.push(await attempt("x = 1"))
      return out
    })
    expect(tried.slice(0, -1).map((r) => r._tag)).toEqual(Array(MAX_TRIES - 1).fill("Failure"))
    const last = tried.at(-1)
    expect(last?._tag === "Success" && last.success).toMatchObject({
      score: 0,
      failure: "scorer_error",
    })
    expect((await attempt("x = 1"))._tag).toBe("Success") // the shim is gone: graded for real
  })

  it("does not count a daemon that is down as a try", async () => {
    await withEnv({ DOCKER_HOST: "unix:///nonexistent/docker.sock" }, async () => {
      for (let i = 0; i < MAX_TRIES + 2; i++) expect((await attempt("y = 2"))._tag).toBe("Failure")
    })
    const after = await attempt("y = 2")
    expect(after._tag === "Success" && after.success).toMatchObject({ score: 1 })
  })

  it("removes containers of a crashed verifier, never a live one's", async () => {
    const make = (name: string) => docker("create", "--name", name, SANDBOX_IMAGE, "true")
    const dead = `schwartz-scorer-99999999-${randomUUID()}`
    const live = `schwartz-scorer-${process.pid}-${randomUUID()}`
    make(dead)
    make(live)
    try {
      await Effect.runPromise(removeLeftovers)
      const names = leftovers()
      expect(names).toContain(live)
      expect(names).not.toContain(dead)
    } finally {
      docker("rm", "-f", live)
      docker("rm", "-f", dead)
    }
  })
})
