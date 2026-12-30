/** Worker updates that the operator approves (SPEC §4.16, §5.8). See update-support.ts. */
import { existsSync } from "node:fs"
import { mkdir, readdir, readFile, rename, rmdir, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { waitFor } from "../src/harness.ts"
import {
  accepted,
  INSTALL,
  inFront,
  machine,
  newKey,
  publish,
  publishByHand,
  repository,
  run,
  s,
  snapshot,
} from "./update-support.ts"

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
