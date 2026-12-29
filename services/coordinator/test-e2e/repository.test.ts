/** The node's git repository (SPEC §5.9), over a real server and with real git clients. */
import type { ChildProcess } from "node:child_process"
import { execFile } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { connect, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { gzipSync } from "node:zlib"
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
  }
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

describe("reading", () => {
  it("takes no account: anyone clones, and fetches what is pushed later", async () => {
    const clone = join(directory, "clone")
    await git(directory, "clone", "--quiet", url(), clone)
    expect(await git(clone, "rev-parse", "HEAD")).toBe(first)
    const next = await commit("read me later")
    await git(source, "push", "--quiet", as(await newToken()), "HEAD:refs/heads/main")
    await git(clone, "fetch", "--quiet")
    expect(await git(clone, "rev-parse", "origin/main")).toBe(next)
  })

  it("is bounded, packed or not, and reaches only git's own requests", async () => {
    const big = new Uint8Array(5 * 1024 * 1024)
    expect((await post(big)).status).toBe(413)
    expect((await post(gzipSync(big), { "content-encoding": "gzip" })).status).toBe(413)
    expect((await post(new Uint8Array([1, 2]), { "content-encoding": "gzip" })).status).toBe(400)
    for (const path of ["/config", "/HEAD", "/objects/info/packs", "/info/refs"])
      expect((await fetch(`${url()}${path}`)).status, path).toBe(404)
  })

  it("runs only so many git processes at once, and is there again afterwards", async () => {
    const request = `GET /schwartz.git/info/refs?service=git-upload-pack HTTP/1.1\r\nHost: x\r\n\r\n`
    const { port } = new URL(base)
    const idle: Array<Socket> = Array.from({ length: 40 }, () => {
      const socket = connect(Number(port), "127.0.0.1").on("error", () => {})
      socket.write(request)
      return socket
    })
    const answers = await Promise.all(
      idle.map(
        (socket) =>
          new Promise<string>((resolve) =>
            socket.once("data", (d: Buffer) => resolve(d.toString().split("\r\n")[0] ?? "")),
          ),
      ),
    )
    for (const socket of idle) socket.destroy()
    expect(answers.every((a) => a === "HTTP/1.1 200 OK" || a.startsWith("HTTP/1.1 503"))).toBe(true)
    expect(answers.some((a) => a.startsWith("HTTP/1.1 503"))).toBe(true)
    // The places are free again.
    expect(await tip()).toMatch(/^[0-9a-f]{64}$/)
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
})
