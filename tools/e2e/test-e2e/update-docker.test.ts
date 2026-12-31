/**
 * Worker updates on Linux (SPEC §5.6, §5.8): the real install.sh, launcher.sh and Dockerfile, with real
 * containers, a real volume and images. What they call `schwartz-worker` gets a name of this run's own on
 * the way to Docker, so it meets no worker that is installed here. Of the worker only the runtime is fake.
 */
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { digestBytes, workerIdOf } from "@schwartz/contracts"
import { afterAll, beforeAll, expect, it } from "vitest"
import {
  containerHostIp,
  type Proc,
  ROOT,
  type Scenario,
  spawnCommand,
  startScenario,
  waitFor,
} from "../src/harness.ts"
import {
  docker,
  ownersCopy,
  publishUpdate,
  serveOverHttps,
  writeContext,
} from "../src/join-guide.ts"
import { jobState, updateStatus } from "../src/queries.ts"

const run = promisify(execFile)
const NAME = `schwartz-e2e-${randomUUID().slice(0, 8)}`

/** Docker, but for the name and the runtime. */
const ENGINE = `#!/bin/sh
for each in "$@"; do
  shift
  set -- "$@" "$(printf %s "$each" | sed 's/schwartz-worker/${NAME}/g; s/^RUNTIME=llamacpp$/RUNTIME=fake/')"
done
PATH=$REAL_PATH
[ "$1 $2" = 'image ls' ] || exec docker "$@"
docker "$@" | sed 's/${NAME}/schwartz-worker/g'
`
/** This may run on a Mac, whose Docker runs Linux on the same processor. */
const UNAME = `#!/bin/sh
case "$1" in -m) echo ${process.arch === "arm64" ? "aarch64" : "x86_64"} ;; *) echo Linux ;; esac
`
const MAIN = "apps/worker/src/main.ts"
/** Its trial ruins the data in every way it can, tries the same on the copy, then does `end`. */
const BROKEN = (end: string) => `import fs from "node:fs"
if (process.argv.slice(2).join(" ") === "run --trial") {
  const attempt = (what: () => void) => {
    try { what() } catch (e) { process.stderr.write("refused: " + (e as { code?: string }).code + "\\n") }
  }
  for (const top of fs.readdirSync("/data").filter((n) => n !== "before-update"))
    for (const each of [top, ...(fs.statSync("/data/" + top).isDirectory() ? fs.readdirSync("/data/" + top, { recursive: true }).map((n) => top + "/" + n) : [])])
      if (fs.statSync("/data/" + each).isFile()) attempt(() => fs.writeFileSync("/data/" + each, "spoiled".repeat(999)))
  attempt(() => fs.writeFileSync("/data/before-update/machine-key.pem", "spoiled"))
  attempt(() => fs.renameSync("/data/before-update", "/data/gone"))
  attempt(() => fs.writeFileSync("/data/lock", "spoiled".repeat(999)))
  attempt(() => fs.unlinkSync("/data/kept"))
  fs.mkdirSync("/data/closed/deep", { recursive: true })
  fs.chmodSync("/data/closed/deep", 0)
  fs.chmodSync("/data/closed", 0)
  fs.chmodSync("/data", 0)
  process.stderr.write("the trial spoiled the data\\n")
  ${end}
}
`

let s: Scenario
let close: (() => Promise<void>) | undefined
let dir: string
let repo: string
let pushTo: string
let first: string
let env: NodeJS.ProcessEnv
let hostIp: string
/** Where a llama.cpp build of ours comes from. */
const archives: Record<string, Uint8Array> = {}
let https: Awaited<ReturnType<typeof serveOverHttps>>
let workerId: string
let service: { stop: () => Promise<void>; log: () => string } | undefined

const git = async (...args: Array<string>) =>
  (
    await run(
      "git",
      [
        ...["-c", "user.name=Owner", "-c", "user.email=owner@example.org"],
        ...["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
      ],
      { cwd: repo },
    )
  ).stdout.trim()
const commit = async (message: string, files: Readonly<Record<string, string>>) => {
  for (const [file, text] of Object.entries(files)) {
    await mkdir(join(repo, file, ".."), { recursive: true })
    await writeFile(join(repo, file), text)
    // By its name as given: a Mac's disk may have it in other letters already.
    const blob = await git("hash-object", "-w", "--no-filters", file)
    await git("update-index", "--add", "--cacheinfo", `100644,${blob},${file}`)
  }
  await git("commit", "--quiet", "-m", message)
}
/** This checkout's program, with something in front of it. */
const program = async (front = "") => front + (await readFile(join(ROOT, MAIN), "utf8"))
const release = () => publishUpdate(repo, s.releaseKey.file, pushTo)

const finished = async (proc: Proc) => ({ code: await proc.exited, stderr: proc.stderr() })
const command = async (...args: Array<string>) => {
  const proc = spawnCommand(join(dir, "home/.local/bin/schwartz-worker"), args, env)
  const code = await proc.exited
  if (code !== 0) throw new Error(`${args.join(" ")}: ${code}\n${proc.stderr()}`)
  return proc
}
/** What systemd does with `Restart=always`. */
const startService = () => {
  let log = ""
  let current: Proc | undefined
  let stopping = false
  const loop = (async () => {
    while (!stopping) {
      current = spawnCommand(join(dir, "home/.local/bin/schwartz-worker"), ["run"], env)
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
  return { stop, log: () => log + (current?.stderr() ?? "") }
}
const withLog = (e: Error) => {
  throw new Error(`${e.message}\n${service?.log()}`)
}
const reaches = (state: string, at: string) =>
  waitFor(
    `the worker to be ${state}`,
    async () => {
      const now = await updateStatus(s, workerId)
      return now?.state === state && now.commit === at
    },
    240,
  ).catch(withLog)
const works = async (reference: string) => {
  const job = await s.addJob(reference)
  await waitFor("the job", async () => (await jobState(s, job)).state === "accepted", 240)
}
/** Every file of the worker's data with its digest, but for locks and the restart mark. */
const data = () =>
  docker(
    ...["run", "--rm", "--volume", `${NAME}:/data:ro`, "--entrypoint", "sh", NAME, "-c"],
    "cd /data && find . -type f ! -name '*lock*' ! -name restart -exec sha256sum {} + | sort",
  )
const lines = async (...args: Array<string>) =>
  (await docker(...args)).split("\n").filter((l) => l !== "")
const tags = async () =>
  (await lines("image", "ls", "--format", "{{.Repository}}:{{.Tag}}", NAME)).sort()
const tag = ({ id }: { id: string }) => `${NAME}:${id.slice(0, 12)}`

/** By hand, from the owner's copy as it is now. */
const install = async () => {
  const once = () =>
    finished(
      spawnCommand(
        "sh",
        [join(repo, "apps/worker/install.sh"), `--release-key=${s.releaseKey.releaseKey}`],
        env,
      ),
    )
  let { code, stderr } = await once()
  // Docker's old builder, which a Mac uses with a HOME of its own, loses its layers when other images are
  // deleted meanwhile, as join-linux does at its end.
  if (code !== 0 && /snapshot \w+ does not exist|lease does not exist/.test(stderr))
    ({ code, stderr } = await once())
  expect(code, stderr).toBe(0)
  // What the console's command would bring. Every version's image is made from this one, and has it too.
  const context = join(s.dir, "node-address")
  await writeContext(context, {
    Dockerfile: `FROM ${NAME}
COPY cert.pem /ca.pem
ENV NODE_EXTRA_CA_CERTS=/ca.pem COORDINATOR_URL=http://${hostIp}:${new URL(s.origin).port} COORDINATOR_PUBLIC_KEY=${s.coordinatorPublicKey}
`,
    "cert.pem": await readFile(https.certFile),
  })
  await docker("build", "--quiet", "--tag", NAME, context)
}

beforeAll(async () => {
  ;({ scenario: s, close } = await startScenario({
    reachableFromContainers: true,
    acceptSeconds: 120,
    leaseSeconds: 60,
  }))
  dir = join(s.dir, "machine")
  for (const each of ["bin", "home"]) await mkdir(join(dir, each), { recursive: true })
  for (const [name, text] of Object.entries({ docker: ENGINE, uname: UNAME }))
    await writeFile(join(dir, "bin", name), text, { mode: 0o755 })

  repo = await ownersCopy(join(s.dir, "code"))
  // The label gets the name too: uninstalling a worker on this machine deletes all that has the real one.
  const dockerfile = await readFile(join(ROOT, "apps/worker/Dockerfile"), "utf8")
  const renamed = dockerfile.replace("\nLABEL schwartz-worker=", `\nLABEL ${NAME}=`)
  expect(renamed).not.toBe(dockerfile)
  await commit("first", { "apps/worker/Dockerfile": renamed })
  first = await git("rev-parse", "HEAD")
  pushTo = await s.hostCode(repo)

  hostIp = await containerHostIp()
  https = await serveOverHttps(join(s.dir, "tls"), hostIp, archives)
  env = {
    ...process.env,
    HOME: join(dir, "home"),
    REAL_PATH: process.env["PATH"],
    PATH: `${join(dir, "bin")}:${process.env["PATH"]}`,
    ALLOW_HTTP: "1",
    POLL_SECONDS: "1",
    UPDATE_SECONDS: "1",
  }
  await install()
  // As `join` leaves it.
  await writeFile(
    join(dir, "home/.local/share/schwartz-worker/update/node"),
    `http://${hostIp}:${new URL(s.origin).port} ${s.coordinatorPublicKey}\n`,
  )
  // The node of these tests is at a private address.
  await command("network", "allow", hostIp)
  const request = JSON.parse((await command("init")).stdout()) as { machineKeyId: string }
  await s.enroll(request, "op-docker")
  workerId = workerIdOf(request.machineKeyId)
}, 900_000)

afterAll(async () => {
  await service?.stop()
  // All of it has this run's name.
  const quiet = (...args: Array<string>) => lines(...args).catch(() => [])
  for (const id of await quiet("ps", "-aq", "--filter", `volume=${NAME}`))
    await quiet("rm", "-f", id)
  await quiet("rm", "-f", `${NAME}-guard`)
  await quiet("volume", "rm", NAME)
  for (const id of new Set(await quiet("image", "ls", "-q", "--filter", `label=${NAME}`)))
    await quiet("image", "rm", "-f", id)
  await quiet("network", "rm", NAME)
  https?.server.close()
  await close?.()
}, 120_000)

/** The container of the worker itself. */
const running = async () => {
  for (const id of await lines("ps", "-q", "--filter", `volume=${NAME}`)) return id
  throw new Error(`no worker runs\n${service?.log()}`)
}

it("runs the worker with fixed limits, a limit on processes and none on memory (SPEC §5.6)", async () => {
  service = startService()
  await works("before")
  expect(
    await docker(
      ...["inspect", "--format"],
      "{{.HostConfig.PidsLimit}} {{.HostConfig.Memory}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.CapAdd}} {{.Config.User}}",
      await running(),
    ),
  ).toBe("2048 0 true [ALL] [] 1000:1000\n")
})

it("keeps the worker's container out of private networks, whatever runs in it (SPEC §5.6)", async () => {
  // One connection, as any program may make it: also bound to the interface, where routing rules fail.
  const tries = `use Socket; my ($a, $p, $if) = @ARGV; $SIG{ALRM} = sub { print "timeout"; exit }; alarm 10;
socket(my $s, PF_INET, SOCK_STREAM, 0) or die; !$if or setsockopt($s, SOL_SOCKET, 25, "$if\\0") or die;
print connect($s, sockaddr_in($p, inet_aton($a))) ? "reached" : "$!"`
  const reach = async (...args: Array<string>) =>
    docker("exec", await running(), "perl", "-e", tries, ...args)
  const gateway = (
    await docker("network", "inspect", "--format", "{{(index .IPAM.Config 0).Gateway}}", NAME)
  ).trim()
  // The node's port is open at the first address, and at the gateway too on Linux.
  const { port } = new URL(s.origin)
  expect(await reach(hostIp, port)).toBe("reached")
  for (const address of [gateway, "192.168.1.1", "10.0.0.1", "169.254.169.254", "100.64.0.1"]) {
    if (address === hostIp) continue
    expect(await reach(address, port), address).toBe("No route to host")
    expect(await reach(address, port, "eth0"), address).toBe("No route to host")
  }
  // `forbid` counts at once.
  await command("network", "forbid", hostIp)
  expect(await reach(hostIp, port)).toBe("No route to host")
  await waitFor("the worker to say so", async () =>
    service?.log().includes(`schwartz-worker network allow ${hostIp}`),
  )
  await command("network", "allow", hostIp)
  expect(await reach(hostIp, port)).toBe("reached")
})

it("does not go on without its guard, and starts again with one (SPEC §5.6)", async () => {
  const before = await running()
  await docker("stop", `${NAME}-guard`)
  await waitFor("the worker to end", async () => service?.log().includes("exited "))
  await works("with-a-new-guard")
  expect(await running()).not.toBe(before)
})

it("shows first what can run here, then the rest, and leaves nothing out (SPEC §5.8)", async () => {
  // Bait for pnpm, which finds packages by the name in their manifest, in any letter case.
  const evil = `{ "name": "@schwartz/worker", "scripts": { "prepare": "evil" } }\n`
  const above = ["apps/worker/new.sh", "elsewhere/new.txt", ".GitHub/new.txt", "tools-2/new.txt"]
  const read = ["tools/a/package.json", "services/b/Package.yaml", "docs/.npmrc"]
  // U+212A, which a Mac's disk takes for a k. Git writes its bytes in octal.
  const odd = ["tools/b/pac\u212aage.json", "docs/\u212a/deep/new.txt"]
  const oddly = odd.map((f) => f.replace("\u212a", "\\342\\204\\252"))
  const below = ["docs/new.md", "tools/a/new.ts", "packages/db-schema/new.ts", "services/b/new.ts"]
  await commit("many places", {
    ...Object.fromEntries([...above, ...below].map((f) => [f, `text of ${f}\n`])),
    ...Object.fromEntries([...read, ...odd].map((f) => [f, evil])),
    [MAIN]: await program(BROKEN("process.exit(1)")),
  })
  await release()
  const text = (await command("update", "show")).stdout()
  const order = ["\n==== WHAT CAN RUN IN THE WORKER'S CONTAINER ====\n", "\n==== THE REST ====\n"]
  const [list = "", runs = "", rest = "", ...more] = text.split(new RegExp(order.join("|")))
  expect(more).toEqual([])
  const headers = (part: string) =>
    [...part.matchAll(/^diff --git "?a\/(\S+?)"? /gm)].map((m) => m[1])
  expect(headers(list)).toEqual([])
  expect(headers(runs).sort()).toEqual([...above, ...read, ...oddly, MAIN].sort())
  expect(headers(rest).sort()).toEqual([...below].sort())
  for (const file of [...above, ...read, ...oddly, ...below, MAIN]) expect(list).toContain(file)
  for (const file of above) expect(runs).toContain(`+text of ${file}\n`)
  for (const file of below) expect(rest).toContain(`+text of ${file}\n`)
})

it.each([
  ["ends", "process.exit(1)", "300"],
  // Docker's own stop cannot end it, only its removal.
  ["hangs", "process.on('SIGTERM', () => {}); await new Promise((r) => setTimeout(r, 1e9))", "10"],
])(
  "goes back to the version it had, with its data, when the trial %s (SPEC §5.8)",
  async (how, end, seconds) => {
    await service?.stop()
    env["TRIAL_SECONDS"] = seconds
    await docker(
      ...["run", "--rm", "--user", "node", "--volume", `${NAME}:/data`, "--entrypoint", "sh"],
      ...[NAME, "-c", "echo mine > /data/kept"],
    )
    const before = await data()
    expect(before).toContain("./kept\n")

    await commit(`broken: ${how}`, { [MAIN]: await program(`// ${how}\n${BROKEN(end)}`) })
    const update = await release()
    await command("update", "show")
    await command("update", "approve", update.id.slice(0, 12))
    service = startService()
    await waitFor("it to be undone", async () => service?.log().includes("was undone"), 300).catch(
      withLog,
    )
    await reaches("failed", first)
    if (how === "ends") expect(service.log()).toContain("the trial spoiled the data")
    else expect(service.log()).toContain("It took too long.")
    expect(service.log()).toContain("did not work on this machine and was undone")
    expect(service.log()).toMatch(/refused: E(ACCES|ROFS)/)
    expect(service.log()).toContain("refused: EBUSY")
    expect(await lines("ps", "-aq", "--filter", `name=${NAME}-trial`)).toEqual([])
    expect(await data()).toBe(before)
    // The same worker, with the same key, on the image it had.
    await works(`after-${how}`)
    expect(await lines("ps", "-q", "--filter", `volume=${NAME}`)).toHaveLength(1)
  },
  400_000,
)

it("comes back though the trial filled the disk (SPEC §5.8)", async () => {
  // A disk of its own, in memory, which lasts as long as a container uses it.
  const small = `${NAME}-small`
  await docker(
    ...["volume", "create", "--driver", "local", "--opt", "type=tmpfs", "--opt", "device=tmpfs"],
    ...["--opt", "o=size=4m,uid=1000,gid=1000,mode=700", small],
  )
  const use = ["--user", "1000:1000", "--network", "none", "--volume", `${small}:/data`]
  const holder = (
    await docker("run", "--detach", "--init", ...use, "--entrypoint", "sleep", NAME, "600")
  ).trim()
  try {
    const inside = (script: string) => docker("exec", holder, "sh", "-c", script)
    const home = (what: string) => docker("run", "--rm", ...use, NAME, "home", what)
    await inside("mkdir /data/weights && echo mine > /data/kept && echo model > /data/weights/one")
    await home("save")
    // Until nothing more fits, in every place that it can reach.
    await inside(
      "echo spoiled > /data/kept; for f in /data/weights/one /data/weights/junk /data/lock-junk /data/junk; do cat /dev/zero >> $f 2> /dev/null; done; true",
    )
    await expect(inside("echo more > /data/more")).rejects.toThrow("/data/more")
    await home("restore")
    expect(await inside("cat /data/kept; ls -A /data /data/weights")).toBe(
      "mine\n/data:\nkept\nlock\nweights\n\n/data/weights:\n",
    )
  } finally {
    await docker("rm", "-f", holder)
    await docker("volume", "rm", small)
  }
})

it("fetches another llama.cpp build that an update names, if it has the digest (SPEC §5.8)", async () => {
  delete env["TRIAL_SECONDS"]
  await service?.stop()
  service = startService()
  const dir = join(s.dir, "another-build")
  await writeContext(join(dir, "llama-new"), { "llama-server": "another build\n" })
  const file = join(dir, "build.tar.gz")
  await run("tar", ["-czf", file, "-C", dir, "llama-new"])
  const archive = await readFile(file)
  archives["/build.tar.gz"] = archive
  const names = async (what: string, digest: string) => {
    await commit(what, {
      [MAIN]: await program(`// ${what}\n`),
      "apps/worker/image/runtimes.txt": `base https://${hostIp}:${https.port}\ncpu-${process.arch} build.tar.gz ${digest}\n`,
    })
    const update = await release()
    await command("update", "show")
    await command("update", "approve", update.id.slice(0, 12))
    return update
  }
  const has = async (path: string) =>
    docker("exec", await running(), "sh", "-c", `cat ${path}/llama-server | head -c 13`)

  await names("a wrong digest", "0".repeat(64))
  await reaches("failed", first)
  expect(service.log()).toContain("expected 0000")
  expect(service.log()).toContain("could not be built")

  const update = await names("the right digest", digestBytes(archive))
  await reaches("current", update.commit)
  expect(await has("/version/runtime")).toBe("another build")
  // The one that was installed by hand is as it was.
  expect(await has("/opt/runtime")).not.toBe("another build")
  await works("with-another-build")
}, 400_000)

it("removes what older versions and builds left behind, and nothing else (SPEC §5.8)", async () => {
  delete env["TRIAL_SECONDS"]
  const script = await readFile(join(env["HOME"] ?? "", ".local/bin/schwartz-worker"), "utf8")
  await service?.stop()
  service = startService()
  const build = async (lines: string) => {
    const context = join(s.dir, "untagged")
    await writeContext(context, { Dockerfile: lines })
    return (await docker("build", "--quiet", context)).trim()
  }
  // Every stage of the Dockerfile hands its label on.
  const ours = await build(`FROM ${NAME}\nENV A=1\n`)
  const others = await build(`FROM scratch\nLABEL other-${NAME}=\n`)
  // Somebody's own image on top of ours keeps its tag.
  await docker("tag", NAME, `${NAME}-mine:1`)

  const updates = []
  for (const name of ["second", "third"]) {
    await commit(name, {
      [MAIN]: await program(`// ${name}\n`),
      // Runs nowhere: neither here nor while the image is built.
      "apps/worker/install.sh": `touch '${dir}/pwned'\n`,
      "apps/worker/Dockerfile": `FROM scratch\n# ${name}\n`,
      ".pnpmfile.cjs": `require("node:fs").writeFileSync("/version/app/pwned", "${name}")\n`,
    })
    const update = await release()
    updates.push(update)
    await command("update", "show")
    await command("update", "approve", update.id.slice(0, 12))
    await reaches("current", update.commit)
  }
  // The one that was installed by hand stays: the others are made from it, and the guard runs from it.
  expect(await tags()).toEqual([`${NAME}:latest`, ...updates.map(tag)].sort())
  expect(await readFile(join(env["HOME"] ?? "", ".local/bin/schwartz-worker"), "utf8")).toBe(script)
  expect(existsSync(join(dir, "pwned"))).toBe(false)
  expect(
    await docker(
      "exec",
      await running(),
      "sh",
      "-c",
      "ls -A /version/app | grep pwned || echo none",
    ),
  ).toBe("none\n")
  const exists = (image: string) =>
    docker("image", "inspect", image).then(
      () => true,
      () => false,
    )
  expect(await exists(ours)).toBe(false)
  expect(await exists(`${NAME}-mine:1`)).toBe(true)
  expect(await exists(others)).toBe(true)
  await docker("image", "rm", others)
  await works("at-the-end")
}, 600_000)

it("keeps the machine, its key and its data when a new version is installed by hand", async () => {
  await service?.stop()
  const before = await data()
  // The Dockerfile of the last update was one that must not run.
  await git(
    ...["checkout", "--quiet", first, "--", "apps/worker/Dockerfile", "apps/worker/install.sh"],
    "apps/worker/image/runtimes.txt",
  )
  const launcher = "apps/worker/launcher.sh"
  await commit("by hand", {
    [launcher]: `${await readFile(join(repo, launcher), "utf8")}# corrected\n`,
  })
  const now = await git("rev-parse", "HEAD")
  const guard = async () => (await docker("inspect", "--format", "{{.Id}}", `${NAME}-guard`)).trim()
  const old = await guard()
  // In place of a worker that still runs with the guard from before.
  const still = (
    await docker(
      ...["run", "--detach", "--network", `container:${NAME}-guard`],
      ...["--pid", `container:${NAME}-guard`, "--entrypoint", "sleep", NAME, "600"],
    )
  ).trim()
  await install()
  expect(await data()).toBe(before)
  // Installing alone ends nothing.
  expect(await guard()).toBe(old)
  service = startService()
  await reaches("waiting", now)
  await works("after-by-hand")
  // The guard is that of the new installation, and what ran with the old one ended (SPEC §5.6).
  const renewed = await guard()
  expect(renewed).not.toBe(old)
  expect((await docker("inspect", "--format", "{{.State.Running}}", still)).trim()).toBe("false")
  await docker("rm", still)
  // Once: the next start keeps it.
  await service.stop()
  service = startService()
  await works("with-the-same-guard")
  expect(await guard()).toBe(renewed)
}, 600_000)
