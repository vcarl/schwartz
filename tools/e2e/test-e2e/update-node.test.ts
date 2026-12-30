/** Worker updates (SPEC §5.8, §5.9): the node's repository, and the owner's tool that releases to it. */
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { connect, type Socket } from "node:net"
import { join } from "node:path"
import { importPrivateKey, signObject, type Update } from "@schwartz/contracts"
import { describe, expect, it, onTestFinished } from "vitest"
import { ROOT, spawnCommand, waitFor } from "../src/harness.ts"
import { guideBlock } from "../src/join-guide.ts"
import {
  automatic,
  newKey,
  offered,
  offeredBundle,
  publish,
  push,
  type Repository,
  repository,
  run,
  s,
  tool,
} from "./update-support.ts"

describe("the node's repository (SPEC §5.9)", () => {
  /** What someone gets who installs a worker from this node: docs/JOIN.md. */
  const cloned = async (repo: Repository) => {
    const dir = join(s.dir, `clone-${crypto.randomUUID()}`)
    await repo.git("clone", "--quiet", `${s.coordinatorUrl}/schwartz.git`, dir)
    return (await run("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim()
  }

  it("gives code that is pushed but not released to nobody who did not ask for it", async () => {
    const repo = await repository("unreleased")
    const key = s.releaseKey
    await publish(repo, key)
    const rita = await automatic("rita", repo)
    const service = rita.service()
    await rita.reaches("current", repo.first)

    const second = await repo.commit("second", { "flavor.sh": "# second\n" })
    await repo.git("push", "--quiet", repo.node, "HEAD:refs/heads/main")
    expect(await repo.git("ls-remote", repo.node, "refs/heads/main")).toContain(second)
    expect((await offered())?.commit).toBe(repo.first)
    expect(await cloned(repo)).toBe(repo.first)
    await rita.asksAgain()
    expect(await rita.status()).toMatchObject({ state: "current", commit: repo.first })
    expect(service.log()).not.toContain("Installing update")

    // One command releases it, and one goes back.
    await publish(repo, key)
    expect(await cloned(repo)).toBe(second)
    await rita.reaches("current", second)
    await publish(repo, key, repo.first)
    expect(await cloned(repo)).toBe(repo.first)
    expect(await repo.git("ls-remote", repo.node, "refs/heads/main")).toContain(second)
  })

  it("offers no release that is damaged, or whose code cannot be cloned", async () => {
    const repo = await repository("damaged")
    const key = s.releaseKey
    await publish(repo, key)
    const good = (await offered()) as Update
    const bundle = await offeredBundle(good)
    const second = await repo.commit("second", { "flavor.sh": "# second\n" })
    await repo.git("push", "--quiet", repo.node, "HEAD:refs/heads/main")

    await push(repo, { ...good, commit: second }, bundle)
    expect(await offered()).toBeNull()
    await push(repo, good, bundle)
    expect(await offered()).toEqual(good)
    await push(repo, good, bundle.with(100, (bundle[100] ?? 0) ^ 1))
    expect(await offered()).toBeNull()
    const elsewhere = signObject(importPrivateKey(await readFile(key.file, "utf8")), {
      ...(({ signature: _, ...rest }) => rest)(good),
      commit: "0".repeat(40),
    })
    await push(repo, elsewhere, bundle)
    expect(await offered()).toBeNull()

    // And none from someone without the push token, whatever they sign.
    const outsider = { ...repo, node: `${s.coordinatorUrl}/schwartz.git` }
    await expect(publish(outsider, key)).rejects.toThrow("could not read Username")
    expect(await offered()).toBeNull()
  })
})

describe("the owner's tool", () => {
  it("prints a line that installs the release, and nothing that a hostile node puts in its place", async () => {
    const repo = await repository("line")
    const { installLine: line } = (await tool(
      repo.dir,
      ...["release", repo.node, "--key", s.releaseKey.file],
    )) as { installLine: string }
    // The push token does not go out with it.
    expect(line).toContain(` ${s.coordinatorUrl}/schwartz.git schwartz && `)
    expect(line).toMatch(new RegExp(` --release-key=${s.releaseKey.releaseKey}$`))
    expect(await tool(repo.dir, "line", repo.node, "--key", s.releaseKey.file)).toEqual({
      installLine: line,
    })
    // Nor is there a line with a key that the node's updates are not signed with.
    const other = await newKey("line")
    await expect(tool(repo.dir, "line", repo.node, "--key", other.file)).rejects.toThrow(
      "signed with this key",
    )
    const [guide = ""] = await guideBlock("Install")
    expect(
      guide
        .replace("https://node.example.org", s.coordinatorUrl)
        .replaceAll("FULL_COMMIT_ID", repo.first)
        .replace("OWNERS_KEY", s.releaseKey.releaseKey),
    ).toBe(line)
    // Where a person's CDPATH may lead: another directory of that name.
    const elsewhere = join(s.dir, "line-elsewhere")
    await repo.git("clone", "--quiet", repo.dir, join(elsewhere, "schwartz"))
    await writeFile(join(elsewhere, "schwartz/flavor.sh"), "unsaved work\n")
    const paste = async (name: string, pasted: string, shell = "sh") => {
      const dir = join(s.dir, `line-${name}`)
      await mkdir(dir)
      const env = {
        ...process.env,
        CDPATH: elsewhere,
        TEST_BIN: dir,
        TEST_DATA: dir,
        SCHWARTZ_COMMIT: "",
        SCHWARTZ_REPO: "",
      }
      const proc = spawnCommand(shell, ["-c", `cd '${dir}' && ${pasted}`], env)
      const code = await proc.exited
      return { code, ran: existsSync(join(dir, "ran")), evil: existsSync(join(dir, "evil")), dir }
    }
    // The shells that a person may have, of those that are here.
    for (const shell of ["sh", "bash", "zsh", "fish", "dash"]) {
      if (
        await run("sh", ["-c", `command -v ${shell}`]).then(
          () => false,
          () => true,
        )
      )
        continue
      const good = await paste(`good-${shell}`, line, shell)
      expect(good, shell).toMatchObject({ code: 0, ran: true })
      expect(await readFile(join(good.dir, "arguments"), "utf8")).toBe(
        `--release-key=${s.releaseKey.releaseKey}\n`,
      )
    }
    expect(await readFile(join(elsewhere, "schwartz/flavor.sh"), "utf8")).toBe("unsaved work\n")

    // The node's owner did not write this. Its branch has the very name that the line asks for, and
    // is the one that a clone starts on: `git checkout <id>` would take it.
    const id = repo.first
    await repo.commit("evil", { "apps/worker/install.sh": 'touch "$TEST_DATA/evil"\n' })
    const evil = await repo.git("rev-parse", "HEAD")
    const bare = join(s.dir, "line-evil.git")
    await repo.git("clone", "--quiet", "--bare", repo.dir, bare)
    for (const ref of [`heads/${id}`, `tags/${id}`])
      await writeFile(join(bare, "refs", ref), `${evil}\n`)
    await writeFile(join(bare, "HEAD"), `ref: refs/heads/${id}\n`)
    const from = (url: string) => line.replace(`${s.coordinatorUrl}/schwartz.git`, url)
    expect(await paste("named", from(bare))).toMatchObject({ code: 0, ran: true, evil: false })

    // Nor for someone whose line was cut, and who goes on with its last part.
    const hostile = from(bare)
    const [start, end] = [hostile.indexOf("git reset"), hostile.indexOf(" && sh ")]
    for (let at = start; at <= end; at += 5) {
      const pasted = `${hostile.slice(0, at)}\n${hostile.slice(end + " && ".length)}`
      expect(await paste(`cut-${at}`, pasted), hostile.slice(0, at)).toMatchObject({ evil: false })
    }

    // Nor with the other hash, where the id is no id, but still a name that a branch can have.
    const fork = await repository("line-fork", "sha256")
    const forkBare = join(s.dir, "line-fork.git")
    await repo.git("clone", "--quiet", "--bare", fork.dir, forkBare)
    for (const ref of [`heads/${id}`, `tags/${id}`])
      await writeFile(join(forkBare, "refs", ref), `${fork.first}\n`)
    await writeFile(join(forkBare, "HEAD"), `ref: refs/heads/${id}\n`)
    const renamed = await paste("other-hash", from(forkBare))
    expect(renamed).toMatchObject({ code: 1, ran: false })
    expect(await readdir(join(renamed.dir, "schwartz"))).toEqual([".git"])

    // A node without the commit: the line ends there, and no file of the node's reaches the disk.
    const lacking = join(s.dir, "line-lacking")
    await mkdir(join(lacking, "apps/worker"), { recursive: true })
    await repo.git("init", "--quiet", lacking)
    await writeFile(join(lacking, "apps/worker/install.sh"), 'touch "$TEST_DATA/evil"\n')
    await repo.git("-C", lacking, "add", "apps/worker/install.sh")
    await repo.git("-C", lacking, "commit", "--quiet", "-m", "evil")
    const without = await paste("without", from(lacking))
    expect(without).toMatchObject({ ran: false, evil: false })
    expect(without.code).not.toBe(0)
    expect(await readdir(join(without.dir, "schwartz"))).toEqual([".git"])
  })

  it("offers nothing that another key signed, and warns of commits nobody expected", async () => {
    const repo = await repository("stolen-token")
    await publish(repo, s.releaseKey)
    const thief = await newKey("stolen-token")
    await repo.commit("the thief's", { "flavor.sh": "# thief\n" })
    await expect(publish(repo, thief)).rejects.toThrow("RELEASE_KEY")
    expect(await offered()).toBeNull()
    const clone = join(s.dir, "stolen-token-clone")
    await repo.git("clone", "--quiet", `${s.coordinatorUrl}/schwartz.git`, clone)
    expect((await run("git", ["rev-parse", "HEAD"], { cwd: clone })).stdout.trim()).toBe(repo.first)

    const main = join(ROOT, "tools/update/src/main.ts")
    const args = [main, "release", repo.node, "--key", s.releaseKey.file, repo.first]
    const { stderr } = await run(process.execPath, args, { cwd: repo.dir })
    expect(stderr).toContain("holds 1 commit that this release does not")
  })

  it("releases while anonymous readers hold all their places", async () => {
    const repo = await repository("crowded")
    const key = s.releaseKey
    const { port } = new URL(s.coordinatorUrl)
    // Each asks again when it is turned away, so that the places stay taken whoever came first.
    const sockets = new Set<Socket>()
    let stopped = false
    const read = () => {
      if (stopped) return
      const socket = connect(Number(port), "127.0.0.1").on("error", () => {})
      sockets.add(socket)
      socket.on("data", () => socket.destroy())
      socket.on("close", () => {
        if (sockets.delete(socket)) setTimeout(read, 100)
      })
      socket.write(
        "POST /schwartz.git/git-upload-pack HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\nx",
      )
    }
    for (let i = 0; i < 12; i++) read()
    onTestFinished(() => {
      stopped = true
      for (const socket of sockets) socket.destroy()
    })
    const refs = `${s.coordinatorUrl}/schwartz.git/info/refs?service=git-upload-pack`
    const taken = () =>
      waitFor("the places to be taken", async () => (await fetch(refs)).status === 503)
    await taken()
    const { commit } = await publish(repo, key)
    await taken()
    expect((await offered())?.commit).toBe(commit)
  })

  it("leaves nothing behind when it is interrupted", async () => {
    const repo = await repository("interrupted")
    const key = s.releaseKey
    const temporary = join(s.dir, "owner-tmp")
    await mkdir(temporary)
    let asked = false
    const silent = createServer(() => {
      asked = true
    })
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r))
    onTestFinished(() => {
      silent.closeAllConnections()
      silent.close()
    })
    const { port } = silent.address() as { port: number }
    const main = join(ROOT, "tools/update/src/main.ts")
    const node = `http://owner:secret@127.0.0.1:${port}/schwartz.git`
    const release = spawn(process.execPath, [main, "release", node, "--key", key.file], {
      cwd: repo.dir,
      env: { ...process.env, TMPDIR: temporary },
      stdio: "ignore",
    })
    const ended = new Promise((resolve) => release.once("exit", resolve))
    await waitFor("it to ask the node", async () => asked)
    expect(await readdir(temporary)).toHaveLength(1)
    release.kill("SIGINT")
    await ended
    expect(await readdir(temporary)).toEqual([])
    // Nor a git that still waits for the node. A signal to git alone does not reach its helpers.
    const processes = async () => (await run("ps", ["-A", "-o", "args"])).stdout.split("\n")
    await expect
      .poll(async () => (await processes()).filter((p) => p.includes(`127.0.0.1:${port}`)), {
        timeout: 20_000,
      })
      .toEqual([])
  })

  it.each([
    ["without its last newline", (pem: string) => pem.trimEnd()],
    ["with the line endings of Windows", (pem: string) => pem.replaceAll("\n", "\r\n")],
    ["with both", (pem: string) => pem.trimEnd().replaceAll("\n", "\r\n")],
  ])("takes a key from stdin as a clipboard may hand it over: %s", async (how, change) => {
    const repo = await repository(`pasted-${how.split(" ").at(-1)}`)
    const key = s.releaseKey
    const args = [join(ROOT, "tools/update/src/main.ts"), "release", repo.node, "--key", "-"]
    const release = spawn(process.execPath, args, {
      cwd: repo.dir,
      stdio: ["pipe", "ignore", "pipe"],
    })
    let said = ""
    release.stderr.on("data", (d: Buffer) => {
      said += d
    })
    release.stdin.end(change(await readFile(key.file, "utf8")))
    expect(await new Promise((resolve) => release.once("close", resolve)), said).toBe(0)
    expect((await offered())?.releaseKey).toBe(key.releaseKey)
  })

  it("says what a release does not bring to Linux workers (SPEC §5.8)", async () => {
    const repo = await repository("by-hand")
    const releases = async () => {
      const args = [join(ROOT, "tools/update/src/main.ts"), "release", repo.node]
      const { stderr } = await run(process.execPath, [...args, "--key", s.releaseKey.file], {
        cwd: repo.dir,
      })
      return stderr
    }
    await releases()
    await repo.commit("program", { "flavor.sh": "# second\n" })
    expect(await releases()).not.toMatch(/by hand/)
    await repo.commit("command", { "apps/worker/launcher.sh": "# changed\n" })
    const changed = await releases()
    expect(changed).toContain("  apps/worker/launcher.sh\n")
    expect(changed).toContain("raise the number")
    await repo.commit("number", { "apps/worker/host": "2\n" })
    expect(await releases()).toContain("went from 1 to 2")
    await repo.commit("no number", { "apps/worker/host": "two\n" })
    await expect(releases()).rejects.toThrow("Nothing was released")
  })

  it("writes no key into a clone, and says when what it is given is none", async () => {
    const repo = await repository("careless")
    const inside = join(repo.dir, "release.key")
    await expect(tool(repo.dir, "keygen", "release.key")).rejects.toThrow("inside a clone")
    await expect(tool(s.dir, "keygen", inside)).rejects.toThrow("inside a clone")
    expect(existsSync(inside)).toBe(false)
    await expect(publish(repo, { file: join(repo.dir, "flavor.sh") })).rejects.toThrow(
      "no release key",
    )
  })
})
