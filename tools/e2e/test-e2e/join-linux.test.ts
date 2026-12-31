/**
 * M2: docs/JOIN.md for "Linux on CPU", followed literally in a Linux container (the machine) that
 * drives this host's Docker engine through its socket and shares no files with it. The commands come
 * from the file itself, so a wrong step fails here. The runtime is the stand-in, laid over the image
 * the install built; the weights come from a local HTTPS server. There is no systemd here, so no service.
 * The code comes from the node, and so does an update, which is built and tried for real.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer, request } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { digestBytes, digestOf } from "@schwartz/contracts"
import { fakeJobFile } from "@schwartz/contracts/fixtures"
import { installStandIn, standInGguf } from "@schwartz/worker-core/testing"
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest"
import {
  addMachine,
  launch,
  newPerson,
  operatorInvite,
  owner,
  signUp,
  visible,
  wordsPrinted,
  wordsShown,
} from "../src/browser.ts"
import {
  containerHostIp,
  DOCKER_CLI,
  type Proc,
  type Scenario,
  spawnCommand,
  startScenario,
  waitFor,
} from "../src/harness.ts"
import {
  docker,
  guideBlock,
  nextVersion,
  ownersCopy,
  publishUpdate,
  serveOverHttps,
  supportedBuilds,
  writeContext,
} from "../src/join-guide.ts"
import { jobState, tickets, updateStatus, waitForPolls, workerRows } from "../src/queries.ts"
import { Transcript } from "../src/review.ts"

const MACHINE = "schwartz-e2e-machine"
const NETWORK = "schwartz-e2e-net"
const PATH_IN_MACHINE =
  "/root/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

/** Runs a shell command in the machine and returns what it printed. */
const inMachine = (command: string, pathAdded = true): Proc =>
  spawnCommand(
    "docker",
    [
      // The wrapper passes ALLOW_HTTP on from its caller: the node here is plain http.
      ...["exec", "-i", "-w", "/root", "-e", "ALLOW_HTTP=1", "-e", "UPDATE_SECONDS=5"],
      ...(pathAdded ? ["-e", `PATH=${PATH_IN_MACHINE}`] : []),
      ...[MACHINE, "sh", "-c", command],
    ],
    process.env,
  )

const ok = async (proc: Proc) => {
  const code = await proc.exited
  if (code !== 0) throw new Error(`exited ${code}\n${proc.stdout()}\n${proc.stderr()}`)
  return proc
}

const transcript = new Transcript()
/** Waits for a command in the machine, writes it and what it printed into the transcript, and returns it. */
const logged = async (title: string, command: string, proc: Proc) => {
  const code = await proc.exited
  transcript.add(title, command, { stdout: proc.stdout(), stderr: proc.stderr(), code })
  return proc
}

/** Every version of the worker that is installed: an update has a tag of its own. */
const images = async () =>
  (await docker("images", "--format", "{{.Repository}}:{{.Tag}}", "schwartz-worker"))
    .split("\n")
    .filter((image) => image !== "")
const stopWorkers = async () => {
  for (const image of await images())
    for (const id of (await docker("ps", "-q", "--filter", `ancestor=${image}`)).split("\n"))
      if (id !== "") await docker("kill", id).catch(() => "")
}

const exists = async (...args: Array<string>) => (await docker(...args)).trim() !== ""

let scratch: string
/** Nothing of these names was here before, so all of it is this test's to delete. */
let ours = false
let https: Awaited<ReturnType<typeof serveOverHttps>> | undefined
let scenario: Scenario | undefined
let closeScenario: (() => Promise<void>) | undefined
let browser: Awaited<ReturnType<typeof launch>>

beforeAll(async () => {
  // Never overwrite a real worker: the install uses these names.
  expect(await exists("images", "-q", "schwartz-worker")).toBe(false)
  expect(await exists("ps", "-aq", "--filter", "name=schwartz-worker")).toBe(false)
  expect(await exists("volume", "ls", "-q", "--filter", "name=schwartz-worker")).toBe(false)
  expect(await exists("ps", "-aq", "--filter", `name=${MACHINE}`)).toBe(false)
  ours = true
  scratch = await mkdtemp(join(tmpdir(), "schwartz-linux-"))
  browser = await launch()
})

afterAll(async () => {
  if (!ours) return
  await transcript.write(
    "join-transcript.md",
    "docs/JOIN.md, followed in a Linux container",
    "Every command of the guide that the test ran, in order, with what it printed. Long output is cut where marked, and tokens, addresses and names of the machine are masked. Steps the guide leaves to the console (opening the invite, comparing the six words, confirming) are in the video.",
  )
  await browser?.close()
  await closeScenario?.()
  https?.server.close()
  const quiet = (...args: Array<string>) => docker(...args).catch(() => "")
  // The guard by its name: it runs from the image that was there before the stand-in was laid over it.
  await quiet("rm", "-f", MACHINE, "schwartz-worker-guard", "schwartz-worker-joining")
  const made = await images().catch(() => [])
  for (const image of made)
    for (const id of (await quiet("ps", "-aq", "--filter", `ancestor=${image}`)).split("\n"))
      if (id !== "") await quiet("rm", "-f", id)
  await quiet("network", "rm", NETWORK, "schwartz-worker")
  await quiet("volume", "rm", "schwartz-worker")
  for (const image of made) await quiet("image", "rm", image)
  await rm(scratch, { recursive: true, force: true })
})

describe("Linux on CPU", () => {
  it("installs, checks, joins, chooses a model, runs unattended, survives a restart, updates, drains and leaves", async () => {
    const started = await startScenario({ console: true, reachableFromContainers: true })
    scenario = started.scenario
    closeScenario = started.close
    const s = scenario
    const releaseKey = s.releaseKey.file
    const copy = await ownersCopy(join(scratch, "copy"))
    const pushTo = await s.hostCode(copy)
    const { commit, installLine } = await publishUpdate(copy, releaseKey, pushTo)

    // The machine, in its own network. Git is in its image.
    await docker("network", "create", NETWORK)
    await docker(
      "run",
      "-d",
      "--name",
      MACHINE,
      "--network",
      NETWORK,
      "-v",
      "/var/run/docker.sock:/var/run/docker.sock",
      "--entrypoint",
      "sleep",
      DOCKER_CLI,
      "infinity",
    )

    const node = `http://${await containerHostIp()}:${new URL(s.origin).port}`
    const [example = ""] = await guideBlock("Install")
    const install = example
      .replace("https://node.example.org", node)
      .replaceAll("FULL_COMMIT_ID", commit)
      .replace("OWNERS_KEY", s.releaseKey.releaseKey)
    // The tool prints what the guide shows. It knows only the address that the owner pushes to.
    expect(installLine.replace(s.coordinatorUrl, node)).toBe(install)
    const installed = await ok(await logged("Install", install, inMachine(install, false)))
    expect(installed.stderr()).toContain("Installed /root/.local/bin/schwartz-worker.")
    // The directory is not on the PATH, so it says what to type: it is added above.
    expect(installed.stderr()).toContain("Next: /root/.local/bin/schwartz-worker join")

    const check = "schwartz-worker doctor"
    const doctor = await ok(await logged("Check", check, inMachine(check)))
    expect(doctor.stdout()).toBe("")
    expect(await supportedBuilds()).toContain(/build ([0-9a-f]{64})/.exec(doctor.stderr())?.[1])

    // The stand-in replaces llama.cpp in the image the install built; its CA lets the worker trust the weights server.
    const standIn = await installStandIn(scratch)
    https = await serveOverHttps(join(scratch, "tls"), await containerHostIp(), {
      "/stand-in.gguf": standInGguf(),
    })
    const context = join(scratch, "layer")
    await writeContext(context, {
      Dockerfile:
        "FROM schwartz-worker\nCOPY --chmod=755 llama-server.mjs /opt/runtime/\nCOPY cert.pem /ca.pem\nENV LLAMA_SERVER=llama-server.mjs NODE_EXTRA_CA_CERTS=/ca.pem ALLOW_HTTP=1\n",
      "llama-server.mjs": await (await import("node:fs/promises")).readFile(
        join(standIn.env.RUNTIME_DIR, "llama-server.mjs"),
      ),
      "cert.pem": await readFile(https.certFile),
    })
    await docker("build", "--tag", "schwartz-worker", context)
    // The wrapper only inspects files you name; the image's own build is read by running the image itself.
    const { runtimeBuild } = JSON.parse(
      await docker("run", "--rm", "schwartz-worker", "inspect", "/opt/runtime"),
    ) as { runtimeBuild: string }

    const spec = standIn.modelSpec
    const sources = [
      {
        digest: digestBytes(standInGguf()),
        size: standInGguf().length,
        url: `https://${await containerHostIp()}:${https.port}/stand-in.gguf`,
      },
    ]
    await s.cli("runtime", "add", spec.runtimeFamily, runtimeBuild)
    const [specFile, sourcesFile] = [
      await s.file("spec.json", spec),
      await s.file("sources.json", sources),
    ]
    await s.cli("model", "add", specFile, "--sources", sourcesFile)

    // The console: the owner invites alice, who adds a machine.
    const boss = await owner(s, browser)
    const alice = await newPerson(browser)
    await signUp(alice, s, await operatorInvite(boss), "alice")
    const joinCommand = await addMachine(alice)
    const [join_ = ""] = await guideBlock("Join")
    const proc = inMachine(join_)
    const type = (text: string) => void proc.child.stdin?.write(`${text}\n`)
    type(joinCommand)
    const printed = await wordsPrinted(proc)
    await visible(alice.page.getByRole("list", { name: "Fingerprint words" }))
    expect(await wordsShown(alice)).toEqual(printed)
    await alice.page.getByRole("button", { name: /^Confirm machine / }).click()
    // The used command goes from the page.
    await waitFor(
      "the command to go",
      async () => (await alice.page.getByLabel("Enrollment command").count()) === 0,
    )
    await waitFor("the models", async () => proc.stderr().includes("Which one?"))
    // Its input stays open, as a terminal does.
    type("9")
    type("1")
    await ok(await logged("Join", join_, proc))
    expect(proc.stderr()).toMatch(/1\) .* stand-in/)
    expect(proc.stderr()).toContain("Chosen: stand-in")
    // The node here is at a private address, which nobody had to type (SPEC §5.6).
    expect(proc.stderr()).toContain(
      `The node is at ${await containerHostIp()}, in your own network`,
    )
    // The line held the key.
    expect(proc.stderr()).not.toContain("twelve words")
    const workerId = (await workerRows(s))[0]?.id ?? ""

    // No systemd in this container: it says so, and what else to do.
    const [serviceCommand = ""] = await guideBlock("Keep it running")
    const service = inMachine(serviceCommand)
    await logged("Keep it running", serviceCommand, service)
    expect(service.stderr()).toContain("schwartz-worker run")

    // Run unattended: what the service manager does, and starts again after a kill.
    const serve = () => inMachine("schwartz-worker run")
    let worker = serve()
    const addJob = async (n: number) =>
      (
        (await s.cli(
          "job",
          "add",
          await s.file(`job-${n}.json`, {
            ...fakeJobFile,
            modelSpecDigest: digestOf(spec),
            requesterReference: `join-${n}`,
          }),
        )) as { jobId: string }
      ).jobId
    const first = await addJob(1)
    await waitFor(
      "the first job",
      async () => (await jobState(s, first)).state === "accepted",
      180,
    ).catch((e) => {
      throw new Error(`${e.message}\n--- worker\n${worker.stderr()}`)
    })

    // The container dies; the worker comes back with the data it kept, and is the same worker.
    await stopWorkers()
    await worker.exited
    transcript.add(
      "Run unattended: `schwartz-worker run`, until the container was killed",
      "schwartz-worker run",
      {
        stdout: worker.stdout(),
        stderr: worker.stderr(),
        code: await worker.exited,
      },
    )
    worker = serve()
    const second = await addJob(2)
    await waitFor(
      "the second job",
      async () => (await jobState(s, second)).state === "accepted",
      180,
    )
    expect((await workerRows(s)).map((w) => w.id)).toEqual([workerId])
    expect((await tickets(s)).map((t) => t.workerId)).toEqual([workerId, workerId])

    // Joining again, on a machine with all that the first time and its jobs left behind, but with no
    // address allowed: the guard is as closed as on a new one.
    await stopWorkers()
    await worker.exited
    const address = await containerHostIp()
    await ok(inMachine(`schwartz-worker network forbid ${address}`))
    const again = inMachine(join_)
    again.child.stdin?.write(`${await addMachine(alice)}\n`)
    await waitFor("the models again", async () => again.stderr().includes("Which one?"), 120).catch(
      (e) => {
        throw new Error(`${e.message}\n${again.stderr()}`)
      },
    )
    again.child.stdin?.write("\n")
    await ok(await logged("Join again", join_, again))
    expect(again.stderr()).toContain(`already enrolled, as worker ${workerId}`)
    expect(again.stderr()).toContain(`The node is at ${address}, in your own network`)
    worker = serve()

    // The node gets another address. One where something else answers changes nothing.
    let through = 0
    const moved = createServer((req, res) => {
      through++
      const upstream = request(
        {
          ...{ host: "127.0.0.1", port: new URL(s.origin).port, path: req.url ?? "/" },
          ...{ method: req.method ?? "GET", headers: req.headers },
        },
        (answer) => {
          res.writeHead(answer.statusCode ?? 502, answer.headers)
          answer.pipe(res)
        },
      ).on("error", () => res.destroy())
      req.pipe(upstream)
    })
    await new Promise<void>((r) => moved.listen(0, "0.0.0.0", r))
    onTestFinished(() => {
      moved.closeAllConnections()
      moved.close()
    })
    const ip = await containerHostIp()
    const kept =
      "cat ~/.local/share/schwartz-worker/update/node ~/.local/share/schwartz-worker/update/network"
    const before = (await ok(inMachine(kept))).stdout()
    const wrong = inMachine(`schwartz-worker node https://${ip}:${https.port}`)
    expect(await wrong.exited).not.toBe(0)
    expect(wrong.stderr()).toContain("Nothing was changed")
    expect((await ok(inMachine(kept))).stdout()).toBe(before)
    const { port } = moved.address() as { port: number }
    const move = `schwartz-worker node http://${ip}:${port}`
    await ok(await logged("The node moves", move, inMachine(move)))
    expect((await ok(inMachine(kept))).stdout()).toBe(before.replace(node, `http://${ip}:${port}`))
    // The running worker ends, and goes on at the new address when the service manager starts it.
    expect(await worker.exited, worker.stderr()).toBe(75)
    worker = serve()
    const polls = through
    await waitFor("polls at the new address", async () => through > polls + 2)

    // An update, read and approved on the machine. The worker ends, and the service manager starts
    // the command again, which builds the update, tries it and becomes it.
    const update = await publishUpdate(await nextVersion(copy), releaseKey, pushTo)
    await alice.page.getByRole("link", { name: "Machines" }).click()
    await visible(alice.page.getByText("An update waits for approval."))
    const show = await ok(
      await logged(
        "Updates: show",
        "schwartz-worker update show",
        inMachine("schwartz-worker update show"),
      ),
    )
    expect(show.stdout()).toContain("+// The next version.")
    const approve = `schwartz-worker update approve ${update.id.slice(0, 12)}`
    await ok(await logged("Updates: approve", approve, inMachine(approve)))
    expect(await worker.exited, worker.stderr()).toBe(75)
    worker = serve()
    await waitFor(
      "the update to run",
      async () => {
        const status = await updateStatus(s, workerId)
        if (status?.state === "failed") throw new Error("the update failed")
        return status?.commit === update.commit && status.state === "current"
      },
      600,
    ).catch((e) => {
      throw new Error(`${e.message}\n--- worker\n${worker.stderr()}`)
    })
    const image = `schwartz-worker:${update.id.slice(0, 12)}`
    expect(await exists("ps", "-q", "--filter", `ancestor=${image}`)).toBe(true)
    expect(await images()).toContain("schwartz-worker:latest")

    // Pause, from the console.
    await alice.page.getByRole("button", { name: `Drain worker ${workerId}` }).click()
    await visible(
      alice.page
        .getByRole("row", { name: new RegExp(workerId) })
        .getByRole("cell", { name: "drained" }),
    )
    const third = await addJob(3)
    await waitForPolls(s, workerId)
    expect(await jobState(s, third)).toMatchObject({ state: "queued", attempts: 0 })

    // Leave: revoke, stop, and delete what the guide lists.
    await alice.page.getByRole("button", { name: `Revoke worker ${workerId}` }).click()
    await alice.page.getByRole("button", { name: "Revoke it" }).click()
    await visible(
      alice.page
        .getByRole("row", { name: new RegExp(workerId) })
        .getByRole("cell", { name: "revoked" }),
    )
    await stopWorkers()
    await worker.exited
    transcript.add(
      "Run unattended: `schwartz-worker run`, started again to install the update",
      "schwartz-worker run",
      {
        stdout: worker.stdout(),
        stderr: worker.stderr(),
        code: await worker.exited,
      },
    )
    const [leave = ""] = await guideBlock("Pause, stop, leave")
    const leaving = `echo yes | ${leave}`
    const left = await ok(await logged("Leave", leaving, inMachine(leaving)))
    expect(left.stderr()).toContain("/root/schwartz")
    expect(await exists("ps", "-aq", "--filter", "name=schwartz-worker")).toBe(false)
    expect(await exists("network", "ls", "-q", "--filter", "name=schwartz-worker")).toBe(false)
    expect(await exists("images", "-q", "schwartz-worker")).toBe(false)
    expect(await exists("volume", "ls", "-q", "--filter", "name=schwartz-worker")).toBe(false)
  }, 1_500_000)
})
