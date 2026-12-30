/** Worker updates in automatic mode (SPEC §4.16, §5.8). Those that are undone are in update-undone.test.ts. */
import { existsSync } from "node:fs"
import { readdir, readFile, rename, symlink } from "node:fs/promises"
import { createServer } from "node:http"
import { join } from "node:path"
import { importPrivateKey, signObject, type Update } from "@schwartz/contracts"
import { describe, expect, it, onTestFinished } from "vitest"
import { ROOT, spawnCommand, waitFor } from "../src/harness.ts"
import { jobState } from "../src/queries.ts"
import {
  accepted,
  automatic,
  inFront,
  machine,
  newKey,
  offered,
  offeredBundle,
  publish,
  publishByHand,
  push,
  repository,
  run,
  s,
} from "./update-support.ts"

describe("automatic mode", () => {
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
    await quinn.asksAgain()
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
      await frank.asksAgain()
      expect(await frank.ran()).toBe(`installed ${repo.first}\n`)
      expect(service.log().split("exited 75").length - 1).toBeLessThanOrEqual(1)
      await frank.ok("update", "approve", update.id)
      await frank.reaches("current", past)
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
