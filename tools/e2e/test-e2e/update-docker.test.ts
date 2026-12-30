/**
 * Worker updates on Linux (SPEC §5.6, §5.8): the Docker branch of launcher.sh, with real containers, a
 * real volume and images. What it calls `schwartz-worker` gets a name of this run's own on the way to
 * Docker, so it meets no worker that is installed here. The versions are small layers over the real
 * worker with the fake runtime; join-linux builds the real image.
 */
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { workerIdOf } from "@schwartz/contracts"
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
import { docker, publishUpdate, writeContext } from "../src/join-guide.ts"
import { jobState, updateStatus } from "../src/queries.ts"

const run = promisify(execFile)
const NAME = `schwartz-e2e-${randomUUID().slice(0, 8)}`
const BASE = `${NAME}-base`

/** Docker, but for the name. */
const ENGINE = `#!/bin/sh
for each in "$@"; do
  shift
  set -- "$@" "$(printf %s "$each" | sed 's/schwartz-worker/${NAME}/g')"
done
[ "$1 $2" = 'image ls' ] || exec docker "$@"
docker "$@" | sed 's/${NAME}/schwartz-worker/g'
`
/** Builds a version's image and writes the command, as the real one does. */
const INSTALL = `#!/bin/sh
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
command=\${SCHWARTZ_COMMAND:-$TEST_DIR/bin/schwartz-worker}
tag="\${SCHWARTZ_UPDATE:+:$(printf %.12s "\${SCHWARTZ_UPDATE:-}")}"
docker build --quiet --tag "${NAME}$tag" "$here/image" >&2
{
  echo '#!/bin/sh'
  echo "self='$TEST_DIR/bin/schwartz-worker' data='$TEST_DIR/data' root='$here' node=''"
  echo "commit='$SCHWARTZ_COMMIT' update='\${SCHWARTZ_UPDATE:-}' repo='$SCHWARTZ_REPO'"
  echo "engine='$TEST_DIR/engine' gpus='' image='schwartz-worker$tag' variant='' path='$PATH'"
  cat "$here/apps/worker/launcher.sh"
} > "$command.tmp"
chmod 755 "$command.tmp"
mv "$command.tmp" "$command"
`
const WORKS = `exec node /app/apps/worker/src/main.ts "$@"\n`
/** Its trial ruins the data but for the copy and the locks, then does `end`. */
const BROKEN = (end: string) =>
  `case "$*" in 'run --trial')
  find /data -type f ! -path '*before-update*' ! -name '*lock*' -exec sh -c 'for f; do echo spoiled > "$f"; done' _ {} +
  rm -f /data/kept && touch /data/added && echo "the trial spoiled the data" >&2
  ${end} ;;
esac
${WORKS}`

let s: Scenario
let close: (() => Promise<void>) | undefined
let dir: string
let repo: string
let pushTo: string
let first: string
let env: NodeJS.ProcessEnv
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
    await git("add", file)
  }
  await git("commit", "--quiet", "-m", message)
}
const release = () => publishUpdate(repo, s.releaseKey.file, pushTo)

const command = async (...args: Array<string>) => {
  const proc = spawnCommand(join(dir, "bin/schwartz-worker"), args, env)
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
      current = spawnCommand(join(dir, "bin/schwartz-worker"), ["run"], env)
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
    ...["run", "--rm", "--volume", `${NAME}:/data:ro`, "--entrypoint", "sh", BASE, "-c"],
    "cd /data && find . -type f ! -name '*lock*' ! -name restart -exec sha256sum {} + | sort",
  )
const lines = async (...args: Array<string>) =>
  (await docker(...args)).split("\n").filter((l) => l !== "")
const tags = async () =>
  (await lines("image", "ls", "--format", "{{.Repository}}:{{.Tag}}", NAME)).sort()
const tag = ({ id }: { id: string }) => `${NAME}:${id.slice(0, 12)}`

beforeAll(async () => {
  ;({ scenario: s, close } = await startScenario({
    reachableFromContainers: true,
    acceptSeconds: 120,
    leaseSeconds: 60,
  }))
  dir = join(s.dir, "machine")
  repo = join(s.dir, "code")
  await mkdir(join(dir, "bin"), { recursive: true })
  await mkdir(join(dir, "data"))
  await writeFile(join(dir, "engine"), ENGINE)
  await chmod(join(dir, "engine"), 0o755)
  // The label gets the name too: uninstalling a worker on this machine deletes all that has the real one.
  const dockerfile = await readFile(join(ROOT, "apps/worker/Dockerfile"), "utf8")
  const renamed = dockerfile.replace("\nLABEL schwartz-worker=", `\nLABEL ${NAME}=`)
  expect(renamed).not.toBe(dockerfile)
  await writeFile(join(s.dir, "Dockerfile"), renamed)
  await docker(
    ...["build", "--file", join(s.dir, "Dockerfile"), "--target", "app", "--tag", BASE, ROOT],
  )

  await mkdir(join(repo, "apps/worker"), { recursive: true })
  await git("init", "--quiet")
  const node = `http://${await containerHostIp()}:${new URL(s.origin).port}`
  await commit("first", {
    "apps/worker/launcher.sh": await readFile(join(ROOT, "apps/worker/launcher.sh"), "utf8"),
    "apps/worker/install.sh": INSTALL,
    "apps/worker/release.pub": `${s.releaseKey.releaseKey}\n`,
    "image/Dockerfile": `FROM ${BASE}
ENV RUNTIME=fake WORKER_HOME=/data COORDINATOR_URL=${node} COORDINATOR_PUBLIC_KEY=${s.coordinatorPublicKey}
RUN install -d -o node -g node -m 700 /data
COPY entry.sh /entry.sh
VOLUME /data
USER node
ENTRYPOINT ["sh", "/entry.sh"]
`,
    "image/entry.sh": WORKS,
  })
  first = await git("rev-parse", "HEAD")
  pushTo = await s.hostCode(repo)

  env = {
    ...process.env,
    TEST_DIR: dir,
    ALLOW_HTTP: "1",
    POLL_SECONDS: "1",
    UPDATE_SECONDS: "1",
  }
  await run("sh", [join(repo, "apps/worker/install.sh")], {
    env: { ...env, SCHWARTZ_COMMIT: first, SCHWARTZ_REPO: join(repo, ".git") },
  })
  const request = JSON.parse((await command("init")).stdout()) as { machineKeyId: string }
  await s.enroll(request, "op-docker")
  workerId = workerIdOf(request.machineKeyId)
  await command("update", "trust", s.releaseKey.releaseKey)
}, 900_000)

afterAll(async () => {
  await service?.stop()
  // All of it has this run's name.
  const quiet = (...args: Array<string>) => lines(...args).catch(() => [])
  for (const id of await quiet("ps", "-aq", "--filter", `volume=${NAME}`))
    await quiet("rm", "-f", id)
  await quiet("volume", "rm", NAME)
  for (const id of new Set(await quiet("image", "ls", "-q", "--filter", `label=${NAME}`)))
    await quiet("image", "rm", "-f", id)
  await quiet("image", "rm", BASE)
  await close?.()
}, 120_000)

it("runs the worker with a limit on processes and none on memory (SPEC §5.6)", async () => {
  service = startService()
  await works("before")
  const [id] = await lines("ps", "-q", "--filter", `ancestor=${NAME}`)
  expect(
    await docker(
      ...["inspect", "--format"],
      "{{.HostConfig.PidsLimit}} {{.HostConfig.Memory}} {{.HostConfig.ReadonlyRootfs}}",
      id ?? "",
    ),
  ).toBe("2048 0 true\n")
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
    "image/entry.sh": BROKEN("exit 1"),
  })
  await release()
  const text = (await command("update", "show")).stdout()
  const order = ["\n==== WHAT CAN RUN ON THIS MACHINE ====\n", "\n==== THE REST ====\n"]
  const [list = "", runs = "", rest = "", ...more] = text.split(new RegExp(order.join("|")))
  expect(more).toEqual([])
  const headers = (part: string) =>
    [...part.matchAll(/^diff --git "?a\/(\S+?)"? /gm)].map((m) => m[1])
  expect(headers(list)).toEqual([])
  expect(headers(runs).sort()).toEqual([...above, ...read, ...oddly, "image/entry.sh"].sort())
  expect(headers(rest).sort()).toEqual([...below].sort())
  for (const file of [...above, ...read, ...oddly, ...below, "image/entry.sh"])
    expect(list).toContain(file)
  for (const file of above) expect(runs).toContain(`+text of ${file}\n`)
  for (const file of below) expect(rest).toContain(`+text of ${file}\n`)
})

it.each([
  ["ends", "exit 1", "300"],
  // Docker's own stop cannot end it, only its removal.
  ["hangs", "trap '' TERM; while :; do sleep 1; done", "10"],
])(
  "goes back to the version it had, with its data, when the trial %s (SPEC §5.8)",
  async (how, end, seconds) => {
    await service?.stop()
    env["TRIAL_SECONDS"] = seconds
    await docker(
      ...["run", "--rm", "--user", "node", "--volume", `${NAME}:/data`, "--entrypoint", "sh"],
      ...[BASE, "-c", "echo mine > /data/kept"],
    )
    const before = await data()
    expect(before).toContain("./kept\n")

    await commit(`broken: ${how}`, { "image/entry.sh": `# ${how}\n${BROKEN(end)}` })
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
    expect(await lines("ps", "-aq", "--filter", `name=${NAME}-trial`)).toEqual([])
    expect(await data()).toBe(before)
    // The same worker, with the same key, on the image it had.
    await works(`after-${how}`)
    expect(await lines("ps", "-q", "--filter", `ancestor=${NAME}`)).toHaveLength(1)
  },
  400_000,
)

it("removes what older versions and builds left behind, and nothing else (SPEC §5.8)", async () => {
  delete env["TRIAL_SECONDS"]
  await service?.stop()
  service = startService()
  const build = async (lines: string) => {
    const context = join(s.dir, "untagged")
    await writeContext(context, { Dockerfile: lines })
    return (await docker("build", "--quiet", context)).trim()
  }
  // Every stage of the Dockerfile hands its label on.
  const ours = await build(`FROM ${BASE}\nENV A=1\n`)
  const others = await build(`FROM scratch\nLABEL other-${NAME}=\n`)
  // Somebody's own image on top of ours keeps its tag.
  await docker("tag", NAME, `${NAME}-mine:1`)

  const updates = []
  for (const name of ["second", "third"]) {
    await commit(name, { "image/entry.sh": `# ${name}\n${WORKS}` })
    const update = await release()
    updates.push(update)
    await command("update", "show")
    await command("update", "approve", update.id.slice(0, 12))
    await reaches("current", update.commit)
  }
  expect(await tags()).toEqual(updates.map(tag).sort())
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
