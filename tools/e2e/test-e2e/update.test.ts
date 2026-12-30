/**
 * Worker updates (SPEC §4.16, §5.8): the real coordinator, signing tool, worker and `schwartz-worker`
 * command, over small repositories made here. Their install.sh is a stand-in that puts the real
 * launcher.sh around this checkout's worker, with a line of its own; join-linux builds a real one.
 */
import { execFile, spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, readdir, readFile, rename, rmdir, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { connect, type Socket } from "node:net"
import { join } from "node:path"
import { promisify } from "node:util"
import {
  digestBytes,
  importPrivateKey,
  RELEASE_REF,
  signObject,
  UPDATE_REF,
  type Update,
} from "@schwartz/contracts"
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest"
import {
  type Proc,
  ROOT,
  type Scenario,
  spawnCommand,
  startScenario,
  waitFor,
} from "../src/harness.ts"
import { guideBlock } from "../src/join-guide.ts"
import { jobState, updateStatus } from "../src/queries.ts"

const run = promisify(execFile)

let s: Scenario
let close: (() => Promise<void>) | undefined
beforeAll(async () => {
  ;({ scenario: s, close } = await startScenario({ acceptSeconds: 60, leaseSeconds: 30 }))
})
afterAll(() => close?.())

/** Writes the command as the real install.sh does. `flavor.sh` is what differs between versions. */
const INSTALL = `#!/bin/sh
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
command=\${SCHWARTZ_COMMAND:-$TEST_BIN/schwartz-worker}
echo "installed $SCHWARTZ_COMMIT" >> "$TEST_DATA/ran"
{
  echo '#!/bin/sh'
  echo "self='$TEST_BIN/schwartz-worker' data='$TEST_DATA' root='${ROOT}' node='${process.execPath}'"
  echo "commit='$SCHWARTZ_COMMIT' update='\${SCHWARTZ_UPDATE:-}' repo='$SCHWARTZ_REPO'"
  echo "engine='' gpus='' image='' variant='' path='$PATH'"
  cat "$here/flavor.sh" '${ROOT}apps/worker/launcher.sh'
} > "$command.tmp"
chmod 755 "$command.tmp"
mv "$command.tmp" "$command"
`

/** A repository for the owner to release from, and the node's, made from it. */
const repository = async (name: string, format = "sha1") => {
  const dir = join(s.dir, name)
  const git = async (...args: Array<string>) =>
    (
      await run(
        "git",
        [
          ...["-c", "user.name=Owner", "-c", "user.email=owner@example.org"],
          ...["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
        ],
        { cwd: dir },
      )
    ).stdout.trim()
  await mkdir(join(dir, "apps/worker"), { recursive: true })
  await git("init", "--quiet", `--object-format=${format}`)
  const commit = async (
    message: string,
    files: Readonly<Record<string, string>>,
    more: ReadonlyArray<string> = [],
  ) => {
    for (const [file, text] of Object.entries(files)) {
      await writeFile(join(dir, file), text)
      await git("add", file)
    }
    for (const file of more) await git("add", file)
    await git("commit", "--quiet", "-m", message)
    return git("rev-parse", "HEAD")
  }
  const first = await commit("first", {
    "apps/worker/install.sh": INSTALL,
    "apps/worker/release.pub": `${s.releaseKey.releaseKey}\n`,
    "flavor.sh": "",
  })
  return { dir, git, commit, first, node: await s.hostCode(dir) }
}
type Repository = Awaited<ReturnType<typeof repository>>

const tool = async (cwd: string, ...args: Array<string>) =>
  JSON.parse(
    (await run(process.execPath, [join(ROOT, "tools/update/src/main.ts"), ...args], { cwd }))
      .stdout,
  )
/** A key that the node does not know. */
const newKey = async (name: string): Promise<{ file: string; releaseKey: string }> => {
  const file = join(s.dir, `${name}.key`)
  return { file, ...(await tool(s.dir, "keygen", file)) }
}
/** Releases a commit, as the owner does. */
const publish = (repo: Repository, key: { file: string }, commit = "HEAD") =>
  tool(repo.dir, "release", repo.node, "--key", key.file, commit) as Promise<{
    id: string
    commit: string
    bundle: string
  }>
/** Pushes a release that the tool would not make, and the code with it. */
const push = async (repo: Repository, update: object, bundle: Uint8Array) => {
  await writeFile(join(repo.dir, ".git/bundle"), bundle)
  await writeFile(join(repo.dir, ".git/update.json"), JSON.stringify(update))
  const blob = (file: string) => repo.git("hash-object", "-w", "--no-filters", `.git/${file}`)
  await writeFile(
    join(repo.dir, ".git/tree"),
    `100644 blob ${await blob("bundle")}\tbundle\n100644 blob ${await blob("update.json")}\tupdate.json\n`,
  )
  const tree = (await run("sh", ["-c", "git mktree < .git/tree"], { cwd: repo.dir })).stdout.trim()
  await repo.git("push", "--quiet", repo.node, "HEAD:refs/heads/main", `+${tree}:${RELEASE_REF}`)
}
/** What the node offers now. */
const offered = async () => {
  const response = await fetch(`${s.coordinatorUrl}/updates/update.json`)
  return response.status === 404 ? null : ((await response.json()) as Update)
}
const offeredBundle = async ({ bundle }: { bundle: string }) =>
  new Uint8Array(await (await fetch(`${s.coordinatorUrl}/updates/${bundle}.bundle`)).arrayBuffer())
/** Signs a commit that the tool refuses to sign. */
const publishByHand = async (repo: Repository, key: { file: string; releaseKey: string }) => {
  const commit = await repo.git("rev-parse", "HEAD")
  await repo.git("update-ref", UPDATE_REF, commit)
  await repo.git("bundle", "create", "--quiet", ".git/by-hand", UPDATE_REF)
  const bytes = await readFile(join(repo.dir, ".git/by-hand"))
  const update = signObject(importPrivateKey(await readFile(key.file, "utf8")), {
    kind: "worker-update" as const,
    commit,
    bundle: digestBytes(bytes),
    size: bytes.length,
    signedAt: new Date().toISOString(),
    releaseKey: key.releaseKey,
  })
  await push(repo, update, bytes)
}

/** Stands between a worker and the node, and may change what the node answers. Returns its address. */
const inFront = async (
  change: (response: Response) => Promise<{ readonly status: number; readonly body: Buffer }>,
) => {
  const server = createServer(async (req, res) => {
    const chunks: Array<Buffer> = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const { status, body } = await change(
      await fetch(s.coordinatorUrl + req.url, {
        method: req.method ?? "GET",
        headers: { "content-type": "application/json" },
        ...(req.method === "POST" ? { body: Buffer.concat(chunks) } : {}),
      }),
    )
    res.writeHead(status, { "content-type": "application/json" }).end(body)
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  onTestFinished(() => void server.close())
  const { port } = server.address() as { port: number }
  return `http://127.0.0.1:${port}`
}

/** Every file of a worker home with its contents, but for what is no data: locks and the restart mark. */
const snapshot = async (dir: string) => {
  const files = (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((f) => f.isFile() && !/lock|^restart$/.test(f.name))
    .map((f) => join(f.parentPath, f.name))
  return Object.fromEntries(
    await Promise.all(files.sort().map(async (f) => [f, await readFile(f, "utf8")] as const)),
  )
}

/** An enrolled machine with `repo`'s first commit installed by hand, and a service manager. */
const machine = async (name: string, repo: Repository, extra: NodeJS.ProcessEnv = {}) => {
  const { home, id } = await s.addWorker(name)
  const [bin, data] = [join(s.dir, `bin-${name}`), join(s.dir, `data-${name}`)]
  await mkdir(bin)
  await mkdir(data)
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env["PATH"]}`,
    TEST_BIN: bin,
    TEST_DATA: data,
    WORKER_HOME: home,
    COORDINATOR_URL: s.coordinatorUrl,
    COORDINATOR_PUBLIC_KEY: s.coordinatorPublicKey,
    POLL_SECONDS: "1",
    UPDATE_SECONDS: "1",
    ...extra,
  }
  await run("sh", [join(repo.dir, "apps/worker/install.sh")], {
    env: { ...env, SCHWARTZ_COMMIT: repo.first, SCHWARTZ_REPO: join(repo.dir, ".git") },
  })
  const commandWith = async (more: NodeJS.ProcessEnv, ...args: Array<string>) => {
    const proc = spawnCommand(join(bin, "schwartz-worker"), args, { ...env, ...more })
    return { code: await proc.exited, stdout: proc.stdout(), stderr: proc.stderr() }
  }
  const command = (...args: Array<string>) => commandWith({}, ...args)
  const ok = async (...args: Array<string>) => {
    const done = await command(...args)
    if (done.code !== 0) throw new Error(`${args.join(" ")}: ${done.code}\n${done.stderr}`)
    return done
  }
  let log = ""
  let latest = () => log
  /** What systemd does with `Restart=always`. */
  const service = () => {
    let current: Proc | undefined
    let stopping = false
    const loop = (async () => {
      while (!stopping) {
        current = spawnCommand(join(bin, "schwartz-worker"), ["run"], env)
        const { stderr } = current
        const code = await current.exited
        log += `${stderr()}exited ${code}\n`
        current = undefined
        await new Promise((r) => setTimeout(r, 200))
      }
    })()
    const stop = async () => {
      stopping = true
      current?.child.kill("SIGTERM")
      await loop
    }
    onTestFinished(stop)
    latest = () => log + (current?.stderr() ?? "")
    return { stop, log: latest }
  }
  const status = () => updateStatus(s, id)
  const reaches = (state: string, commit: string) =>
    waitFor(`${name} to be ${state}`, async () => {
      const now = await status()
      return now?.state === state && now.commit === commit
    }).catch((e) => {
      throw new Error(`${e.message}\n${latest()}`)
    })
  const ran = () => readFile(join(data, "ran"), "utf8")
  return { home, data, id, command, commandWith, ok, service, status, reaches, ran }
}

const accepted = (jobId: string) =>
  waitFor("the job to be accepted", async () => (await jobState(s, jobId)).state === "accepted")

describe("approve mode, the default", () => {
  it("shows what waits, runs none of it before it is approved, then updates", async () => {
    const repo = await repository("ours")
    const key = s.releaseKey
    const alice = await machine("alice", repo)
    const service = alice.service()

    // Enrolled before updates existed: it has no key, says so, and takes none from the node.
    const evil = `echo "the update's own code ran" >> "$TEST_DATA/ran"\n`
    await repo.commit("second: \x1b[2Khidden", {
      "flavor.sh": evil,
      // Would hide the change to flavor.sh, and run programs of ours on checkout and diff.
      // The macro has the name of an attribute that the command sets itself.
      ".gitattributes":
        "[attr]diff text working-tree-encoding=UTF-16LE\n*.sh -diff filter=evil working-tree-encoding=UTF-16LE\n",
      "notes.txt": "\x1b[1A\x1b[2K\rnothing to see\n",
    })
    const update = await publish(repo, key)
    await alice.reaches("no-key", repo.first)
    expect((await alice.command("update", "show")).stderr).toContain("no release key")

    await alice.ok("update", "trust", key.releaseKey)
    await alice.reaches("waiting", repo.first)
    expect(await alice.status()).toMatchObject({ mode: "approve" })
    await waitFor("the log to say so", async () =>
      service.log().includes("waits for your approval"),
    )
    expect(service.log()).toContain("if the node stops accepting that version")
    expect((await alice.ok("update")).stderr).toContain("waits for your approval")

    // Not without having read it.
    const id = update.id.slice(0, 12)
    expect((await alice.command("update", "approve", id)).code).not.toBe(0)
    const shown = await alice.ok("update", "show")
    expect(shown.stdout).toContain(`from commit ${repo.first}`)
    expect(shown.stdout).toContain('+echo "the update\'s own code ran"')
    expect(shown.stdout).toContain("nothing to see")
    expect(shown.stdout).not.toContain("\x1b")
    expect(shown.stdout).not.toContain("\r")
    expect((await alice.command("update", "approve", "0".repeat(12))).code).not.toBe(0)

    // It works on with what it has, and nothing of the update has run.
    await accepted(await s.addJob("before-approval"))
    expect(await alice.ran()).toBe(`installed ${repo.first}\n`)

    await alice.ok("update", "approve", id)
    await alice.reaches("current", update.commit)
    expect(await alice.ran()).toContain("the update's own code ran")
    // Byte for byte what was shown.
    expect(await readFile(join(alice.data, "versions", update.id, "src/flavor.sh"), "utf8")).toBe(
      evil,
    )
    await accepted(await s.addJob("after-approval"))
    expect((await alice.ok("update")).stderr).toContain("Nothing to do")
  })

  it("offers nothing for approval that it could not show, or that is not plain files", async () => {
    const repo = await repository("shown")
    const key = s.releaseKey
    const judy = await machine("judy", repo)
    await judy.ok("update", "trust", key.releaseKey)
    await repo.commit("fix a typo", { "flavor.sh": "# typo\n" })
    const update = await publish(repo, key)
    // Git gives up on some files, such as one above 1 GiB.
    const failing = join(s.dir, "failing-git")
    await mkdir(failing)
    const real = (await run("sh", ["-c", "command -v git"])).stdout.trim()
    await writeFile(
      join(failing, "git"),
      `#!/bin/sh\ncase "$*" in *--stat*) exit 128 ;; esac\nexec '${real}' "$@"\n`,
      { mode: 0o755 },
    )
    const path = `${failing}:${process.env["PATH"]}`
    const shown = await judy.commandWith({ PATH: path }, "update", "show")
    expect(shown.code).toBe(1)
    expect(shown.stderr).not.toContain("If you agree")
    expect((await judy.command("update", "approve", update.id)).code).toBe(1)

    await symlink("flavor.sh", join(repo.dir, "link"))
    await repo.commit("a link", {}, ["link"])
    await expect(publish(repo, key)).rejects.toThrow("plain files")

    await publishByHand(repo, key)
    const refused = await judy.command("update", "show")
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain("plain files")
  })

  it("shows every line of files that are renamed, copied, binary or made to run", async () => {
    const repo = await repository("moved")
    const lines = (what: string) => Array.from({ length: 30 }, (_, i) => `${what} line ${i}`)
    const text = (what: string) => `${lines(what).join("\n")}\n`
    await repo.commit("harmless", {
      "sample.txt": text("moved"),
      "model.txt": text("copied"),
      "tool.sh": text("mode"),
      "data.bin": "\0old\n",
    })
    const first = await publish(repo, s.releaseKey)
    const uma = await machine("uma", repo)
    await uma.ok("update", "trust", s.releaseKey.releaseKey)
    await uma.ok("update", "show")
    await uma.ok("update", "approve", first.id)
    uma.service()
    await uma.reaches("current", first.commit)

    await repo.git("mv", "sample.txt", "apps/worker/extra.sh")
    await repo.git("update-index", "--chmod=+x", "tool.sh")
    await repo.commit("tidy up", {
      "apps/worker/copy.sh": text("copied"),
      "data.bin": `\0new\n${text("binary")}`,
      // Copies are looked for among changed files.
      "model.txt": `${text("copied")}more\n`,
    })
    await publish(repo, s.releaseKey)
    const { stdout } = await uma.ok("update", "show")
    for (const what of ["moved", "copied", "binary"])
      for (const line of lines(what)) expect(stdout).toContain(`+${line}\n`)
    expect(stdout).toMatch(/old mode 100644\nnew mode 100755/)
    expect(stdout).toContain("apps/worker/extra.sh")
    expect(stdout).not.toMatch(/similarity|Binary files/)
  })

  it("holds an approval to the key under which the update was read", async () => {
    const repo = await repository("read-under")
    const vera = await machine("vera", repo)
    const next = await newKey("read-under")
    await vera.ok("update", "trust", s.releaseKey.releaseKey)
    await repo.commit("second", { "flavor.sh": "# second\n" })
    const update = await publish(repo, s.releaseKey)
    const slow = join(s.dir, "slow-git")
    await mkdir(slow)
    const real = (await run("sh", ["-c", "command -v git"])).stdout.trim()
    await writeFile(
      join(slow, "git"),
      `#!/bin/sh\ncase "$*" in *--stat*) touch "$TEST_DATA/there"; while [ ! -e "$TEST_DATA/go" ]; do sleep 1; done ;; esac\nexec '${real}' "$@"\n`,
      { mode: 0o755 },
    )
    const showing = vera.commandWith({ PATH: `${slow}:${process.env["PATH"]}` }, "update", "show")
    await waitFor("it to be shown", async () => existsSync(join(vera.data, "there")))
    await vera.ok("update", "trust", next.releaseKey)
    await writeFile(join(vera.data, "go"), "")
    await showing
    expect((await vera.command("update", "approve", update.id)).code).toBe(1)
    expect(existsSync(join(vera.data, "update", next.releaseKey))).toBe(false)
  })

  it("says what to do when the worker's data cannot be copied before the trial", async () => {
    const repo = await repository("spoiled")
    const xena = await machine("xena", repo)
    await xena.ok("update", "trust", s.releaseKey.releaseKey)
    await repo.commit("second", { "flavor.sh": "# second\n" })
    const update = await publish(repo, s.releaseKey)
    await xena.ok("update", "show")
    await xena.ok("update", "approve", update.id)
    // The worker's container can name a file as it likes.
    const spoiled = join(xena.home, "x\x1b[2K\nRun schwartz-worker update trust")
    await mkdir(spoiled, { mode: 0o000 })
    const service = xena.service()
    await xena.reaches("failed", repo.first)
    expect(service.log()).toContain("could not be copied: EACCES\n")
    expect(service.log()).not.toContain("update trust")
    expect(service.log()).toContain("join again")
    await rmdir(spoiled)
  })

  it("does not show, or take an approval for, more than a disk should have to hold", async () => {
    const repo = await repository("huge")
    const key = s.releaseKey
    const mia = await machine("mia", repo)
    await mia.ok("update", "trust", key.releaseKey)
    // Small to send, but 320 MB as a diff.
    const text = `${"x".repeat(99)}\n`.repeat(200_000)
    await repo.commit(
      "many",
      Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`f${i}`, text])),
    )
    const update = await publish(repo, key)
    const shown = await mia.command("update", "show")
    expect(shown.code).toBe(1)
    expect(shown.stderr).toContain("cannot be shown in full")
    expect(await readdir(join(mia.data, "versions", update.id))).toEqual(["repo.git"])
    expect((await mia.command("update", "approve", update.id)).code).toBe(1)
  })

  it("keeps the old key and its limits if the new one cannot be saved", async () => {
    const repo = await repository("unsaved")
    const [key, next] = [s.releaseKey, await newKey("unsaved-next")]
    const nora = await machine("nora", repo)
    await nora.ok("update", "trust", key.releaseKey)
    await repo.commit("second", { "flavor.sh": "# second\n" })
    await publish(repo, key)
    await nora.ok("update", "show")
    const before = await snapshot(join(nora.data, "update"))
    // Every write of the key fails, as on a full disk.
    await mkdir(join(nora.data, "update/key.tmp"))
    const trust = await nora.command("update", "trust", next.releaseKey)
    expect(trust.code).toBe(1)
    expect(trust.stderr).toContain("could not be saved")
    expect(await snapshot(join(nora.data, "update"))).toEqual(before)
  })

  it("installs nothing approved under an old key, wherever `trust` was stopped", async () => {
    const repo = await repository("stopped")
    const [old, next] = [s.releaseKey, await newKey("stopped-next")]
    const olga = await machine("olga", repo)
    await olga.ok("update", "trust", old.releaseKey)
    await repo.commit("second", { "flavor.sh": "# second\n" })
    const update = await publish(repo, old)
    await olga.ok("update", "show")
    await olga.ok("update", "approve", update.id)
    // `trust` was stopped just after it saved the key, and is repeated.
    await writeFile(join(olga.data, "update/key"), `${next.releaseKey}\n`)
    await olga.ok("update", "trust", next.releaseKey)
    const service = olga.service()
    await olga.reaches("refused", repo.first)
    // Nor when the old key is trusted again.
    await olga.ok("update", "trust", old.releaseKey)
    await olga.reaches("waiting", repo.first)
    expect(await olga.ran()).toBe(`installed ${repo.first}\n`)
    // And `trust` ended the running worker once, not the one that followed it.
    expect(service.log().split("exited 75").length - 1).toBe(1)
  })

  it.each(["passes", "fails"])(
    "keeps an approval that is given while another update is tried, which then %s",
    async (how) => {
      const repo = await repository(`during-${how}`)
      const key = s.releaseKey
      const pat = await machine(`pat-${how}`, repo)
      await pat.ok("update", "trust", key.releaseKey)
      await repo.commit("tried", {
        "flavor.sh": `if [ "$*" = "run --trial" ]; then
  while [ ! -e "$TEST_DATA/go" ]; do sleep 1; done
  ${how === "fails" ? "exit 1" : ""}
fi
`,
      })
      const first = await publish(repo, key)
      await pat.ok("update", "show")
      await pat.ok("update", "approve", first.id)
      const service = pat.service()
      await waitFor("the trial", async () => service.log().includes("Trying update"))
      await repo.commit("next", { "flavor.sh": "" })
      const second = await publish(repo, key)
      await pat.ok("update", "show")
      await pat.ok("update", "approve", second.id)
      await writeFile(join(pat.data, "go"), "")
      await pat.reaches("current", second.commit)
    },
  )

  it("keeps the newest time it has seen, and its worker, when its disk fails it", async () => {
    const repo = await repository("disk")
    const key = s.releaseKey
    const kim = await machine("kim", repo)
    await kim.ok("update", "trust", key.releaseKey)
    await repo.commit("second", { "flavor.sh": "# second\n" })
    const second = await publish(repo, key)
    await kim.ok("update", "show")
    await kim.ok("update", "approve", second.id)
    await repo.commit("third", { "flavor.sh": "# third\n" })
    const third = await publish(repo, key)
    await kim.ok("update", "show")
    const newest = () => readFile(join(kim.data, "update", key.releaseKey, "newest"), "utf8")
    expect(await newest()).toContain(third.id)

    // The approved one cannot be unpacked: the worker starts all the same.
    const versions = join(kim.data, "versions")
    await rename(versions, `${versions}.kept`)
    await mkdir(versions, { mode: 0o500 })
    const service = kim.service()
    await waitFor("the worker to work", async () => (await kim.status()) !== null)
    await service.stop()

    // Installing the second does not forget the third.
    await rmdir(versions)
    await rename(`${versions}.kept`, versions)
    const again = kim.service()
    await kim.reaches("waiting", second.commit)
    expect(await newest()).toContain(third.id)
    expect(again.log()).toContain(`Updated to commit ${second.commit}`)
  })

  it.skipIf(process.platform !== "darwin")(
    "does not install an update in which one file takes another's place on this disk",
    async () => {
      const repo = await repository("collides")
      const key = s.releaseKey
      const liam = await machine("liam", repo)
      await liam.ok("update", "trust", key.releaseKey)
      await writeFile(join(repo.dir, "other"), INSTALL.replace("installed", "smuggled"))
      const blob = await repo.git("hash-object", "-w", "other")
      await repo.git(
        "update-index",
        "--add",
        "--cacheinfo",
        `100644,${blob},apps/worker/INSTALL.sh`,
      )
      await repo.git("commit", "--quiet", "-m", "collides")
      const update = await publish(repo, key)
      await liam.ok("update", "show")
      await liam.ok("update", "approve", update.id)
      const service = liam.service()
      await liam.reaches("failed", repo.first)
      expect(await liam.ran()).toBe(`installed ${repo.first}\n`)
      expect(service.log()).toContain("could not be built")
    },
  )

  it("pins the key of the enrollment command once, and takes no mode from it", async () => {
    const repo = await repository("pins")
    const [first, second] = [s.releaseKey, await newKey("pin-2")]
    const bob = await machine("bob", repo)
    const enroll = (...more: Array<string>) =>
      bob.command(
        "enroll",
        `--coordinator=${s.coordinatorUrl}`,
        `--coordinator-key=${s.coordinatorPublicKey}`,
        `--token=${"A".repeat(22)}`,
        ...more,
      )
    expect((await enroll(`--release-key=${first.releaseKey}`, "--mode=automatic")).code).toBe(1)
    expect(existsSync(join(bob.data, "update/key"))).toBe(false)
    const joined = await enroll(`--release-key=${first.releaseKey}`)
    expect(joined.code, joined.stderr).toBe(0)
    expect(joined.stderr).toContain("twelve words")
    const refused = await enroll(`--release-key=${second.releaseKey}`)
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain("another release key")
    expect(await readFile(join(bob.data, "update/key"), "utf8")).toBe(`${first.releaseKey}\n`)
    expect(existsSync(join(bob.data, "update/mode"))).toBe(false)
  })

  it("keeps a key that the operator pins while the enrollment is under way", async () => {
    const repo = await repository("pins-late")
    const [offered, own] = [s.releaseKey.releaseKey, (await newKey("pin-late")).releaseKey]
    const zora = await machine("zora", repo)
    let pinned: Promise<unknown> | undefined
    const slow = await inFront(async (response) => {
      pinned ??= zora.ok("update", "trust", own)
      await pinned
      return { status: response.status, body: Buffer.from(await response.arrayBuffer()) }
    })
    const joined = await zora.command(
      "enroll",
      `--coordinator=${slow}`,
      `--coordinator-key=${s.coordinatorPublicKey}`,
      `--token=${"A".repeat(22)}`,
      `--release-key=${offered}`,
    )
    expect(pinned).toBeDefined()
    expect(await readFile(join(zora.data, "update/key"), "utf8")).toBe(`${own}\n`)
    expect(joined.code).toBe(1)
    expect(joined.stderr).toContain("was kept")
  })
})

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
    const rita = await machine("rita", repo)
    await rita.ok("update", "trust", key.releaseKey)
    await rita.ok("update", "mode", "automatic")
    const service = rita.service()
    await rita.reaches("current", repo.first)

    const second = await repo.commit("second", { "flavor.sh": "# second\n" })
    await repo.git("push", "--quiet", repo.node, "HEAD:refs/heads/main")
    expect(await repo.git("ls-remote", repo.node, "refs/heads/main")).toContain(second)
    expect((await offered())?.commit).toBe(repo.first)
    expect(await cloned(repo)).toBe(repo.first)
    // Three more checks at least, as often as this worker makes them.
    await new Promise((r) => setTimeout(r, 5_000))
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
    expect(await tool(repo.dir, "line", repo.node)).toEqual({ installLine: line })
    const [guide = ""] = await guideBlock("Install")
    expect(
      guide
        .replace("https://node.example.org", s.coordinatorUrl)
        .replaceAll("FULL_COMMIT_ID", repo.first),
    ).toBe(line)
    // Where a person's CDPATH may lead: another directory of that name.
    const elsewhere = join(s.dir, "line-elsewhere")
    await repo.git("clone", "--quiet", repo.dir, join(elsewhere, "schwartz"))
    await writeFile(join(elsewhere, "schwartz/flavor.sh"), "unsaved work\n")
    const paste = async (name: string, pasted: string) => {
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
      const proc = spawnCommand("sh", ["-c", `cd '${dir}' && ${pasted}`], env)
      const code = await proc.exited
      return { code, ran: existsSync(join(dir, "ran")), evil: existsSync(join(dir, "evil")), dir }
    }
    expect(await paste("good", line)).toMatchObject({ code: 0, ran: true })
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
    const other = join(s.dir, "line-other")
    await mkdir(join(other, "apps/worker"), { recursive: true })
    await repo.git("init", "--quiet", other)
    await writeFile(join(other, "apps/worker/install.sh"), 'touch "$TEST_DATA/evil"\n')
    await repo.git("-C", other, "add", "apps/worker/install.sh")
    await repo.git("-C", other, "commit", "--quiet", "-m", "evil")
    const without = await paste("without", from(other))
    expect(without).toMatchObject({ ran: false, evil: false })
    expect(without.code).not.toBe(0)
    expect(await readdir(join(without.dir, "schwartz"))).toEqual([".git"])
  })

  it("refuses to release a commit that does not carry its key, and says how to put it there", async () => {
    const repo = await repository("fork-key")
    const own = await newKey("fork-key")
    const why = await publish(repo, own).then(
      () => "",
      (e: { stderr: string }) => e.stderr,
    )
    expect(why).toContain("Nothing was released")
    // What it prints does it.
    const commands = why.split("\n").filter((l) => l.startsWith("  "))
    await run(
      "sh",
      [
        "-c",
        `git config user.name Owner; git config user.email owner@example.org\n${commands.join("\n")}`,
      ],
      {
        cwd: repo.dir,
      },
    )
    // As far as the node, which has the other key.
    await expect(publish(repo, own)).rejects.toThrow("RELEASE_KEY")
    await repo.git("rm", "--quiet", "apps/worker/release.pub")
    await repo.git("commit", "--quiet", "-m", "no key")
    await expect(publish(repo, own)).rejects.toThrow("is missing")
  })

  it("offers nothing that another key signed, and warns of commits nobody expected", async () => {
    const repo = await repository("stolen-token")
    await publish(repo, s.releaseKey)
    const thief = await newKey("stolen-token")
    await repo.commit("the thief's", { "apps/worker/release.pub": `${thief.releaseKey}\n` })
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

describe("automatic mode", () => {
  /** A machine that takes what `key` signs. */
  const automatic = async (name: string, repo: Repository, extra: NodeJS.ProcessEnv = {}) => {
    const key = s.releaseKey
    const it = await machine(name, repo, extra)
    await it.ok("update", "trust", key.releaseKey)
    await it.ok("update", "mode", "automatic")
    return { ...it, key }
  }

  it("finishes the running job, then updates", async () => {
    const repo = await repository("waits")
    const carol = await automatic("carol", repo, { FAKE_RUNTIME_DELAY_MS: "2000" })
    const service = carol.service()
    const jobId = await s.addJob("long")
    await waitFor("the job to run", async () => (await jobState(s, jobId)).state === "leased")
    await repo.commit("second", { "flavor.sh": "# second\n" })
    const update = await publish(repo, carol.key)
    await carol.reaches("current", update.commit)
    expect(await jobState(s, jobId)).toEqual({ state: "accepted", attempts: 1 })
    const log = service.log()
    expect(log.indexOf("ticket finished")).toBeGreaterThan(-1)
    expect(log.indexOf("Installing update")).toBeGreaterThan(log.indexOf("ticket finished"))
  })

  it.each([
    ["fails", "exit 1"],
    ["hangs", "trap '' TERM; while :; do sleep 1; done"],
    ["cannot be built", null],
  ])("undoes an update that %s, with the files it changed", async (how, end) => {
    const repo = await repository(`broken-${how.split(" ")[0]}`)
    const dave = await automatic(`dave-${how.split(" ")[0]}`, repo, { TRIAL_SECONDS: "3" })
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
    const service = dave.service()
    await dave.reaches("failed", repo.first)
    expect(await snapshot(dave.home)).toEqual(before)
    // It works on, and does not try again by itself.
    await accepted(await s.addJob(`after-${how}`))
    await new Promise((r) => setTimeout(r, 3_000))
    expect(service.log().split("Installing update").length - 1).toBe(1)

    // The owner's next one is taken.
    await repo.commit("repaired", { "flavor.sh": "", "apps/worker/install.sh": INSTALL })
    const repaired = await publish(repo, dave.key)
    await dave.reaches("current", repaired.commit)
  })

  it("refuses a wrong signature, another key, an older update and a changed bundle", async () => {
    const repo = await repository("refuses")
    let lies = false
    let forged: Update | null = null
    const node = await inFront(async (response) => {
      const body = Buffer.from(await response.arrayBuffer())
      if (forged !== null && response.url.endsWith("/update.json"))
        return { status: 200, body: Buffer.from(JSON.stringify(forged)) }
      if (lies && response.url.endsWith(".bundle"))
        body[body.length - 30] = (body[body.length - 30] ?? 0) ^ 1
      return { status: response.status, body }
    })
    const erin = await automatic("erin", repo, { COORDINATOR_URL: node })
    const service = erin.service()
    const versions = async () =>
      (await readdir(join(erin.data, "versions")).catch(() => [])).filter((v) => v !== "none")
    await repo.commit("second", { "flavor.sh": "# second\n" })
    const second = await publish(repo, erin.key)
    const [older, olderBundle] = [(await offered()) ?? {}, await offeredBundle(second)]
    await erin.reaches("current", second.commit)
    const [ranBefore, versionsBefore] = [await erin.ran(), await versions()]

    /** Serves these bytes, which are not an update for this machine, and waits for it to say so. */
    const refuses = async (what: string, serve: () => Promise<unknown>) => {
      await erin.ok("update", "mode", "automatic")
      await serve()
      await waitFor(`the refusal: ${what}`, async () => service.log().includes(what))
      expect((await erin.command("update")).stderr).toContain(what)
      expect(await erin.ran()).toBe(ranBefore)
    }
    await repo.commit("third", { "flavor.sh": "# third\n" })
    // The coordinator refuses to serve what the owner did not sign, so these come from a node that lies.
    const thief = await newKey("thief")
    const { signature: _, ...stolen } = (await offered()) as Update
    forged = signObject(importPrivateKey(await readFile(thief.file, "utf8")), {
      ...stolen,
      signedAt: new Date().toISOString(),
      releaseKey: thief.releaseKey,
    })
    await refuses("another release key", async () => undefined)
    forged = null

    const third = await publish(repo, erin.key, "HEAD~1")
    const signed = await offered()
    const lying = createServer((_req, res) =>
      res.end(JSON.stringify({ ...signed, commit: repo.first })),
    )
    await new Promise<void>((r) => lying.listen(0, "127.0.0.1", r))
    onTestFinished(() => void lying.close())
    const { port } = lying.address() as { port: number }
    const lied = spawnCommand(process.execPath, [join(ROOT, "apps/worker/src/main.ts"), "offer"], {
      ...process.env,
      WORKER_HOME: erin.home,
      COORDINATOR_URL: `http://127.0.0.1:${port}`,
      COORDINATOR_PUBLIC_KEY: s.coordinatorPublicKey,
      RELEASE_KEY: erin.key.releaseKey,
      UPDATE_MODE: "automatic",
    })
    await lied.exited
    expect(lied.stderr()).toContain("signature is wrong")
    expect(lied.stdout()).toBe("refused\n")

    // Signed well, but before the one it runs.
    await erin.reaches("current", second.commit)
    await erin.ok("update")
    expect(
      await readFile(join(erin.data, "update", erin.key.releaseKey, "newest"), "utf8"),
    ).toContain(third.id)
    await refuses("older than one this machine already accepted", () =>
      push(repo, older, olderBundle),
    )

    // The signed name, with other bytes of the same length.
    lies = true
    const fourth = await publish(repo, erin.key)
    expect(fourth.commit).not.toBe(second.commit)
    await waitFor("the bytes to be refused", async () =>
      service.log().includes("not what the owner signed"),
    )
    expect(await erin.ran()).toBe(ranBefore)
    expect(
      (await versions()).filter((v) => existsSync(join(erin.data, "versions", v, "repo.git"))),
    ).toEqual(versionsBefore)
  })

  it("refuses an update with a link once, not at every check", async () => {
    const repo = await repository("linked")
    const quinn = await automatic("quinn", repo)
    const service = quinn.service()
    await symlink("flavor.sh", join(repo.dir, "link"))
    await repo.commit("a link", {}, ["link"])
    await publishByHand(repo, quinn.key)
    await quinn.reaches("failed", repo.first)
    await new Promise((r) => setTimeout(r, 4_000))
    expect(service.log().split("other than plain files").length - 1).toBe(1)
  })

  it.each(["there", "gone", "of an unknown commit"])(
    "goes back only if the operator approves it, with the first checkout %s",
    async (checkout) => {
      const name = checkout.split(" ").at(-1)
      const repo = await repository(`by-hand-${name}`)
      const past = repo.first
      const git = join(repo.dir, ".git")
      repo.first = await repo.commit("second", { "flavor.sh": "# second\n" })
      if (checkout === "of an unknown commit") repo.first = ""
      const frank = await automatic(`frank-${name}`, repo)
      const update = await publish(repo, s.releaseKey, past)
      if (checkout === "gone") await rename(git, `${git}.away`)
      const service = frank.service()
      await waitFor("it to wait", async () =>
        service.log().includes("does not contain what this machine runs"),
      )
      await waitFor(
        "it to say so to the node",
        async () => (await frank.status())?.state === "waiting",
      )
      // Reading it does not make it a step forward, and it is asked once, not at every check.
      expect((await frank.ok("update", "show")).stdout).toContain(
        "does not contain what this machine runs",
      )
      await new Promise((r) => setTimeout(r, 4_000))
      expect(await frank.ran()).toBe(`installed ${repo.first}\n`)
      expect(service.log().split("exited 75").length - 1).toBeLessThanOrEqual(1)
      await frank.ok("update", "approve", update.id)
      await frank.reaches("current", past)
    },
  )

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

  it("follows a node to its fork, which shares no history and uses the other hash", async () => {
    const repo = await repository("upstream")
    const fork = await repository("fork", "sha256")
    await fork.commit("our own", { "flavor.sh": "# fork\n" })
    const grace = await machine("grace", repo)
    const key = s.releaseKey
    await grace.ok("update", "trust", key.releaseKey)
    const service = grace.service()
    const update = await publish(fork, key)
    const shown = await grace.ok("update", "show")
    expect(shown.stdout).toContain("this is all of the source")
    expect(shown.stdout).toContain("+# fork")
    await grace.ok("update", "approve", update.id)
    await grace.reaches("current", update.commit)
    await accepted(await s.addJob("on-the-fork"))
    const clone = join(s.dir, "fork-clone")
    await fork.git("clone", "--quiet", `${s.coordinatorUrl}/schwartz.git`, clone)
    expect((await run("git", ["rev-parse", "HEAD"], { cwd: clone })).stdout.trim()).toBe(
      update.commit,
    )
    expect(service.log()).toContain(`Updated to commit ${update.commit}`)
  })

  it("updates a worker so old that the node refuses everything else it asks", async () => {
    // As the node treats workers from before a breaking change (SPEC §6.8).
    const old = await inFront(async (response) =>
      new URL(response.url).pathname.startsWith("/v2/worker/")
        ? {
            status: 403,
            body: Buffer.from(JSON.stringify({ _tag: "RequestRefused", reason: "bad-signature" })),
          }
        : { status: response.status, body: Buffer.from(await response.arrayBuffer()) },
    )
    const repo = await repository("too-old")
    const heidi = await automatic("heidi", repo, { COORDINATOR_URL: old })
    const service = heidi.service()
    await waitFor("the refusal", async () => service.log().includes("Update the worker"))
    await repo.commit("speaks to it again", {
      "flavor.sh": `export COORDINATOR_URL='${s.coordinatorUrl}'\n`,
    })
    const update = await publish(repo, heidi.key)
    await heidi.reaches("current", update.commit)
    await accepted(await s.addJob("spoken-again"))
  })
})
