/** The node's git repository (SPEC §5.9), over a real server and with real git clients. */
import type { ChildProcess } from "node:child_process"
import { execFile, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { gzipSync } from "node:zlib"
import { digestBytes, generateKeyPair, RELEASE_REF, signObject } from "@schwartz/contracts"
import { makeTestDatabase } from "@schwartz/db-schema/testing"
import { Effect, Exit, Scope } from "effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type Env, execCli, runCli, s3, serve } from "./support.ts"

const directory = mkdtempSync(join(tmpdir(), "coordinator-repository-"))
const scope = Effect.runSync(Scope.make())
/** No credential helper of the person who runs this may learn, or offer, a test's token. */
const gitEnv = {
  PATH: process.env["PATH"],
  HOME: directory,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
}
const git = async (cwd: string, ...args: ReadonlyArray<string>) =>
  (
    await promisify(execFile)(
      "git",
      ["-c", "user.name=Owner", "-c", "user.email=owner@example.org", ...args],
      { cwd, env: gitEnv },
    )
  ).stdout.trim()

const key = generateKeyPair()
let env: Env = {}
let server: ChildProcess | undefined
let base = ""
const source = join(directory, "source")
const cli = <A>(...args: ReadonlyArray<string>) => runCli<A>(env, ...args)
const url = () => `${base}/schwartz.git`
const as = (token: string) => url().replace("://", `://owner:${token}@`)
const newToken = async () => (await cli<{ token: string }>("repository", "token")).token
const commit = async (message: string) => {
  writeFileSync(join(source, "file"), message)
  await git(source, "add", "file")
  await git(source, "commit", "--quiet", "-m", message)
  return git(source, "rev-parse", "HEAD")
}
const tip = async () => (await git(directory, "ls-remote", url(), "refs/heads/main")).split("\t")[0]
/** Starts a node, asks it for `path`, and stops it. No status if it does not start. */
const starts = async (its: Env, path = "/updates/update.json") => {
  const node = spawn(process.execPath, [join(import.meta.dirname, "../src/main.ts"), "serve"], {
    env: its,
  })
  let said = ""
  node.stderr.on("data", (d: Buffer) => {
    said += d
  })
  // By then all that it said is here.
  const closed = new Promise<null>((resolve) => node.once("close", () => resolve(null)))
  const listening = new Promise<string | null>((resolve) =>
    node.stdout.on("data", (d: Buffer) =>
      resolve(/"listening":"([^"]+)"/.exec(d.toString())?.[1] ?? null),
    ),
  )
  const at = await Promise.race([listening, closed])
  const status = at === null ? null : (await fetch(`${at}${path}`)).status
  node.kill("SIGTERM")
  await closed
  return { status, said }
}
const REFS = "/schwartz.git/info/refs?service=git-upload-pack"
/** What a plain clone checks out, or nothing. */
const headOf = async (at: string) => (await git(directory, "ls-remote", at, "HEAD")).split("\t")[0]
const wants = "application/x-git-upload-pack-request"
const post = (body: Uint8Array<ArrayBuffer>, headers = {}, service = "git-upload-pack") =>
  fetch(`${url()}/${service}`, {
    method: "POST",
    headers: { "content-type": wants, ...headers },
    body,
  })

let first = ""
beforeAll(async () => {
  mkdirSync(source)
  // The hash that this repository uses: the node has to take over what its source has.
  await git(source, "init", "--quiet", "--object-format=sha256", "--initial-branch=trunk")
  first = await commit("first")
  await git(source, "branch", "private")
  env = {
    ...process.env,
    ...s3,
    DATABASE_URL: await Effect.runPromise(Scope.provide(makeTestDatabase, scope)),
    COORDINATOR_KEY_FILE: join(directory, "coordinator.pem"),
    REPOSITORY_DIR: join(directory, "node.git"),
    TMPDIR: join(directory, "tmp"),
    RELEASE_KEY: key.publicKey,
  }
  mkdirSync(join(directory, "tmp"))
  await cli("keygen")
  await cli("migrate")
  await cli("repository", "create", source)
  ;({ server, base } = await serve(env))
})
afterAll(async () => {
  const stopped = new Promise((resolve) => server?.once("exit", resolve))
  server?.kill("SIGTERM")
  if (server !== undefined) await stopped
  await Effect.runPromise(Scope.close(scope, Exit.void))
  rmSync(directory, { recursive: true, force: true })
})

it("is made from any clone, with one branch, and is not made twice", async () => {
  expect(await git(directory, "ls-remote", url())).toBe(`${first}\tHEAD\n${first}\trefs/heads/main`)
  await expect(cli("repository", "create", source)).rejects.toThrow("already exists")

  const shallow = join(directory, "shallow")
  await commit("second")
  await git(directory, "clone", "--quiet", "--depth=1", `file://${source}`, shallow)
  const other = { ...env, REPOSITORY_DIR: join(directory, "other.git") }
  await expect(execCli(other, "repository", "create", shallow)).rejects.toThrow("unshallow")
  // Nor is anything left of one that fails, not even next to it, but what was there before stays.
  const empty = join(directory, "empty")
  await git(directory, "init", "--quiet", empty)
  await expect(execCli(other, "repository", "create", empty)).rejects.toThrow()
  expect(readdirSync(directory).filter((name) => name.includes("other.git"))).toEqual([])
  const taken = join(directory, "taken")
  mkdirSync(taken)
  writeFileSync(join(taken, "mine"), "")
  const onTaken = { ...env, REPOSITORY_DIR: taken }
  await expect(execCli(onTaken, "repository", "create", source)).rejects.toThrow("already exists")
  expect(readdirSync(taken)).toEqual(["mine"])

  // Not in the way of the next try, which is from a checkout of no branch, as CI's are.
  await git(source, "checkout", "--quiet", "--detach")
  const loose = await commit("on no branch")
  const made = await runCli<{ commit: string }>(other, "repository", "create", source)
  expect(made.commit).toBe(loose)
  expect(
    await git(join(directory, "other.git"), "for-each-ref", "--format=%(objectname) %(refname)"),
  ).toBe(`${loose} refs/heads/main`)
  await git(source, "checkout", "--quiet", "trunk")
})

it("is served without a restart when it is made after the node started", async () => {
  const later = { ...env, REPOSITORY_DIR: join(directory, "later.git") }
  const node = await serve(later)
  try {
    const { commit: made } = await runCli<{ commit: string }>(later, "repository", "create", source)
    expect(await headOf(`${node.base}/schwartz.git`)).toBe(made)
  } finally {
    const stopped = new Promise((resolve) => node.server.once("exit", resolve))
    node.server.kill("SIGTERM")
    await stopped
  }
})

describe("reading", () => {
  it("takes no account: anyone clones, and fetches what is pushed later", async () => {
    const clone = join(directory, "clone")
    await git(directory, "clone", "--quiet", url(), clone)
    expect(await git(clone, "rev-parse", "HEAD")).toBe(first)
    const next = await commit("read me later")
    await git(source, "push", "--quiet", as(await newToken()), "HEAD:refs/heads/main")
    await git(clone, "fetch", "--quiet")
    expect(await git(clone, "rev-parse", "origin/main")).toBe(next)
    // A push alone does not choose what a new clone gets (SPEC §5.9).
    expect(await headOf(url())).toBe(first)
  })

  it("gives a new clone nothing that a push chose, in a repository from before that rule", async () => {
    const root = join(import.meta.dirname, "../../..")
    // Made from what the coordinator runs from, and from something else.
    for (const [name, from] of [
      ["old", root],
      ["old-unknown", source],
    ] as const) {
      const dir = join(directory, `${name}.git`)
      const old = { ...env, REPOSITORY_DIR: dir }
      const { commit: created } = await runCli<{ commit: string }>(
        old,
        "repository",
        "create",
        from,
      )
      await git(dir, "symbolic-ref", "HEAD", "refs/heads/main")
      const thiefs = await git(dir, "commit-tree", "-p", created, "-m", "x", `${created}^{tree}`)
      await git(dir, "update-ref", "refs/heads/main", thiefs)
      // While that cannot be put right, the node runs, but nobody clones from it.
      writeFileSync(join(dir, "HEAD.lock"), "")
      const stuck = await starts(old, REFS)
      expect(stuck.status).toBe(404)
      expect(stuck.said).toContain(`delete ${join(dir, "HEAD.lock")}`)
      rmSync(join(dir, "HEAD.lock"))
      // Nor while git cannot say what `HEAD` follows.
      const failing = join(directory, `${name}-bin`)
      mkdirSync(failing)
      const real = (await promisify(execFile)("sh", ["-c", "command -v git"])).stdout.trim()
      writeFileSync(
        join(failing, "git"),
        `#!/bin/sh\ncase "$*" in *"symbolic-ref --quiet HEAD") exit 128 ;; esac\nexec '${real}' "$@"\n`,
        { mode: 0o755 },
      )
      const unsure = { ...old, PATH: `${failing}:${process.env["PATH"]}` }
      expect((await starts(unsure, REFS)).status).toBe(404)
      const node = await serve(old)
      try {
        const at = `${node.base}/schwartz.git`
        expect(await headOf(at)).toBe(from === root ? created : "")
        expect(await git(dir, "rev-parse", "refs/heads/main")).toBe(thiefs)
        const clone = join(directory, `${name}-clone`)
        await git(directory, "clone", "--quiet", at, clone)
        expect(readdirSync(clone).length > 1).toBe(from === root)
      } finally {
        const stopped = new Promise((resolve) => node.server.once("exit", resolve))
        node.server.kill("SIGTERM")
        await stopped
      }
    }
  })

  it("is bounded, packed or not, and reaches only git's own requests", async () => {
    const big = new Uint8Array(5 * 1024 * 1024)
    expect((await post(big)).status).toBe(413)
    expect((await post(gzipSync(big), { "content-encoding": "gzip" })).status).toBe(413)
    expect((await post(new Uint8Array([1, 2]), { "content-encoding": "gzip" })).status).toBe(400)
    for (const path of ["/config", "/HEAD", "/objects/info/packs", "/info/refs"])
      expect((await fetch(`${url()}${path}`)).status, path).toBe(404)
  })

  it("gives a place back when git is done", async () => {
    const refs = `${url()}/info/refs?service=git-upload-pack`
    const ask = async () => {
      const response = await fetch(refs)
      await response.arrayBuffer()
      return response.status
    }
    // Many more than there are places. How many of them meet depends on the machine, so whether the
    // limit holds is for the next test, whose readers stay.
    const answers = await Promise.all(Array.from({ length: 40 }, ask))
    expect(answers.filter((status) => status !== 200 && status !== 503)).toEqual([])
    expect(answers.filter((status) => status === 200).length).toBeGreaterThanOrEqual(8)
    await expect.poll(ask, { timeout: 20_000 }).toBe(200)
    expect(await tip()).toMatch(/^[0-9a-f]{64}$/)
  })

  it("counts a reader before it takes in what they send", async () => {
    const { port } = new URL(base)
    let refused = 0
    const sockets = Array.from({ length: 12 }, () => {
      const socket = connect(Number(port), "127.0.0.1").on("error", () => {})
      // The rest never comes.
      socket.write(
        `POST /schwartz.git/git-upload-pack HTTP/1.1\r\nHost: x\r\nContent-Type: ${wants}\r\nContent-Length: 1000\r\n\r\nx`,
      )
      return socket.on("data", (d: Buffer) => {
        if (d.toString().startsWith("HTTP/1.1 503")) refused++
      })
    })
    // Four, or more if the readers of the test before are only just leaving.
    await expect.poll(() => refused, { timeout: 20_000 }).toBeGreaterThanOrEqual(4)
    for (const socket of sockets) socket.destroy()
    await expect
      .poll(async () => (await fetch(`${url()}/info/refs?service=git-upload-pack`)).status, {
        timeout: 20_000,
      })
      .toBe(200)
  })
})

describe("pushing", () => {
  it("takes the token that the owner made last, until it is revoked", async () => {
    const push = (to: string) => git(source, "push", "--quiet", to, "HEAD:refs/heads/main")
    const old = await newToken()
    const token = await newToken()
    const before = await tip()
    const next = await commit("pushed")
    for (const to of [url(), as("wrong"), as(old)])
      await expect(push(to), to).rejects.toThrow(/could not read Username|Authentication failed/)
    // Nor by going past the first request, where git learns that it needs one.
    const direct = await post(new Uint8Array(4), {}, "git-receive-pack")
    expect(direct.status).toBe(401)
    expect(await tip()).toBe(before)

    await push(as(token))
    expect(await tip()).toBe(next)
    await cli("repository", "revoke")
    await commit("after it was revoked")
    await expect(push(as(token))).rejects.toThrow("Authentication failed")
    expect(await tip()).toBe(next)
  })

  it("never rewrites or deletes a branch", async () => {
    const to = as(await newToken())
    const latest = await commit("latest")
    await git(source, "push", "--quiet", to, "HEAD:refs/heads/main")
    await expect(git(source, "push", to, `+${first}:refs/heads/main`)).rejects.toThrow(
      "non-fast-forward",
    )
    await expect(git(source, "push", to, ":refs/heads/main")).rejects.toThrow("deletion prohibited")
    expect(await tip()).toBe(latest)
  })

  it("writes branches and the release only, and no name twice but for its case", async () => {
    const to = as(await newToken())
    const push = (ref: string) => git(source, "push", "--quiet", to, `HEAD:${ref}`)
    await git(source, "push", "--quiet", to, "HEAD:refs/heads/main")
    const before = await git(directory, "ls-remote", url())
    for (const ref of ["refs/tags/v", "refs/replace/x", "refs/schwartz/other"])
      await expect(push(ref), ref).rejects.toThrow("only branches")
    // As after `create`, when no file of main's own is there to collide with.
    await git(join(directory, "node.git"), "pack-refs", "--all")
    for (const ref of ["refs/heads/Main", "refs/heads/MAIN/x", "refs/heads/m\u00e4in"])
      await expect(push(ref), ref).rejects.toThrow(/differs only|plain ASCII/)
    await expect(
      git(source, "push", to, "HEAD:refs/heads/New", "HEAD:refs/heads/new"),
    ).rejects.toThrow("differs only")
    expect(await git(directory, "ls-remote", url())).toBe(before)
    await push("refs/heads/topic/New")
  })

  it("is answered only once all of it arrived, or a proxy drops the rest", async () => {
    const token = await newToken()
    const { port } = new URL(base)
    const socket = connect(Number(port), "127.0.0.1")
    let answered = ""
    socket.on("data", (d: Buffer) => {
      answered += d.toString("latin1")
    })
    const auth = Buffer.from(`owner:${token}`).toString("base64")
    socket.write(
      `POST /schwartz.git/git-receive-pack HTTP/1.1\r\nHost: x\r\nAuthorization: Basic ${auth}\r\nContent-Type: application/x-git-receive-pack-request\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n00\r\n`,
    )
    await new Promise((r) => setTimeout(r, 2_000))
    expect(answered).toBe("")
    socket.write("2\r\n00\r\n0\r\n\r\n")
    await expect.poll(() => answered, { timeout: 20_000 }).toContain("HTTP/1.1 200")
    socket.destroy()
  })
})

describe("a push that does not end well", () => {
  const objects = join(directory, "node.git/objects")
  const incoming = () => readdirSync(objects).filter((name) => name.startsWith("tmp_objdir"))
  /** Sends the first half of a push, and returns once git is writing it down. */
  const halfAPush = async (token: string) => {
    const { port } = new URL(base)
    const line = `${await tip()} ${await git(source, "rev-parse", "HEAD")} refs/heads/main\0 report-status side-band-64k object-format=sha256`
    const { stdout: pack } = await promisify(execFile)(
      "sh",
      ["-c", "git rev-parse HEAD^{tree}:big | git pack-objects --stdout -q"],
      { cwd: source, env: gitEnv, encoding: "buffer", maxBuffer: 2 ** 26 },
    )
    const before = incoming().length
    const socket = connect(Number(port), "127.0.0.1").on("error", () => {})
    socket.write(
      `POST /schwartz.git/git-receive-pack HTTP/1.1\r\nHost: x\r\nAuthorization: Basic ${Buffer.from(`owner:${token}`).toString("base64")}\r\nContent-Type: application/x-git-receive-pack-request\r\nContent-Length: ${line.length + 8 + pack.length}\r\n\r\n`,
    )
    socket.write(`${(line.length + 4).toString(16).padStart(4, "0")}${line}0000`)
    socket.write(pack.subarray(0, pack.length / 2))
    await expect.poll(() => incoming().length, { timeout: 20_000 }).toBeGreaterThan(before)
    return socket
  }

  it("leaves nothing on the node when the client goes away, and frees its place", async () => {
    writeFileSync(join(source, "big"), randomBytes(3_000_000))
    await git(source, "add", "big")
    await commit("big")
    const token = await newToken()
    for (let round = 0; round < 3; round++) {
      const pushes = [await halfAPush(token), await halfAPush(token)]
      for (const socket of pushes) socket.destroy()
      await expect.poll(incoming, { timeout: 20_000 }).toEqual([])
    }
    await git(source, "push", "--quiet", as(token), "HEAD:refs/heads/main")
    expect(incoming()).toEqual([])
  })

  it("is cleaned up at the next start if the node was killed, unless it may still run", async () => {
    for (const [name, hours] of [
      ["tmp_objdir-incoming-old", 2],
      ["tmp_objdir-incoming-new", 0],
    ] as const) {
      mkdirSync(join(objects, name, "pack"), { recursive: true })
      writeFileSync(join(objects, name, "pack/tmp_pack_x"), "x")
      const at = new Date(Date.now() - hours * 3600_000)
      utimesSync(join(objects, name), at, at)
    }
    const again = await serve(env)
    const stopped = new Promise((resolve) => again.server.once("exit", resolve))
    again.server.kill("SIGTERM")
    await stopped
    expect(incoming()).toEqual(["tmp_objdir-incoming-new"])
    rmSync(join(objects, "tmp_objdir-incoming-new"), { recursive: true })
  })

  it("is refused when the coordinator's own hook could not run, which git would pass over", async () => {
    // A copy, so that the checkout stays as it is.
    const copy = join(directory, "coordinator")
    const here = join(import.meta.dirname, "..")
    for (const name of ["src", "hooks", "package.json"])
      cpSync(join(here, name), join(copy, name), { recursive: true })
    symlinkSync(join(here, "node_modules"), join(copy, "node_modules"))
    chmodSync(join(copy, "hooks/pre-receive"), 0o644)
    const token = await newToken()
    const other = await serve(env, join(copy, "src/main.ts"))
    try {
      const to = `${other.base.replace("://", `://owner:${token}@`)}/schwartz.git`
      const before = await git(directory, "ls-remote", url())
      await expect(git(source, "push", to, "HEAD:refs/tags/v")).rejects.toThrow("500")
      rmSync(join(copy, "hooks/pre-receive"))
      await expect(git(source, "push", to, "HEAD:refs/tags/v")).rejects.toThrow("500")
      expect(await git(directory, "ls-remote", url())).toBe(before)
    } finally {
      const stopped = new Promise((resolve) => other.server.once("exit", resolve))
      other.server.kill("SIGTERM")
      await stopped
    }
  })
})

const release = async (text: string, by = key) => {
  const bundle = Buffer.from(text)
  const update = signObject(by, {
    kind: "worker-update" as const,
    commit: await git(source, "rev-parse", "HEAD"),
    bundle: digestBytes(bundle),
    size: bundle.length,
    signedAt: new Date().toISOString(),
    releaseKey: by.publicKey,
  })
  const files = { "update.json": JSON.stringify(update), bundle: text }
  const index = { GIT_INDEX_FILE: join(directory, `index-${text}`) }
  const inIndex = async (...args: ReadonlyArray<string>) =>
    (
      await promisify(execFile)("git", args, { cwd: source, env: { ...gitEnv, ...index } })
    ).stdout.trim()
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(directory, name), content)
    const blob = await inIndex("hash-object", "-w", join(directory, name))
    await inIndex("update-index", "--add", "--cacheinfo", `100644,${blob},${name}`)
  }
  const tree = await inIndex("write-tree")
  const to = as(await newToken())
  await git(source, "push", "--quiet", to, "HEAD:refs/heads/main", `+${tree}:${RELEASE_REF}`)
  return update
}
const offered = async () => {
  const response = await fetch(`${base}/updates/update.json`)
  if (response.status !== 200) return null
  const { bundle } = (await response.json()) as { bundle: string }
  const file = await fetch(`${base}/updates/${bundle}.bundle`)
  return file.status === 200 ? file.text() : `${file.status}`
}

describe("the offered release", () => {
  it("outlives a cleaned temporary directory, and a file that is lost or damaged", async () => {
    await release("one")
    expect(await offered()).toBe("one")
    for (const name of readdirSync(join(directory, "tmp")))
      rmSync(join(directory, "tmp", name), { recursive: true })
    expect(await offered()).toBe("one")
    const file = join(directory, "node.git/offered.bundle")
    rmSync(file)
    expect(await offered()).toBe("one")
    // Of the same size.
    writeFileSync(file, "eno")
    expect(await offered()).toBe("one")
    expect(readFileSync(file, "utf8")).toBe("one")
  })

  it("stays when the next one cannot be written, as on a full disk", async () => {
    const blocked = join(directory, "node.git/offered.bundle.next")
    expect(existsSync(blocked)).toBe(false)
    mkdirSync(join(blocked, "x"), { recursive: true })
    await release("two")
    expect(await offered()).toBe("one")
    rmSync(blocked, { recursive: true })
    await release("three")
    expect(await offered()).toBe("three")
  })

  it("names the lock that a killed git left on HEAD, and what to do about it", async () => {
    const lock = join(directory, "node.git/HEAD.lock")
    writeFileSync(lock, "")
    const stuck = await starts(env)
    expect(stuck.status).toBe(404)
    expect(stuck.said).toContain(`delete ${lock}`)
    // It may belong to a git that still runs.
    expect(existsSync(lock)).toBe(true)
    rmSync(lock)
    expect((await starts(env)).status).toBe(200)
  })

  it("is the owner's, whatever the holder of the push token signs", async () => {
    await commit("the owner's")
    await release("four")
    const owners = await headOf(url())
    await commit("the thief's")
    await release("five", generateKeyPair())
    expect(await offered()).toBeNull()
    expect(await headOf(url())).toBe(owners)
  })
})

describe("the setting RELEASE_KEY", () => {
  it("is needed to offer any release, and the node says so", async () => {
    await release("seven")
    expect(await starts(env)).toMatchObject({ status: 200 })
    const without = await starts({ ...env, RELEASE_KEY: undefined })
    expect(without.status).toBe(404)
    expect(without.said).toContain("RELEASE_KEY is not set")
    const wrong = await starts({ ...env, RELEASE_KEY: "-----BEGIN PRIVATE KEY-----" })
    expect(wrong.status).toBeNull()
    expect(wrong.said).toContain("RELEASE_KEY must be")
    expect(wrong.said).not.toContain("BEGIN PRIVATE")
  })
})
