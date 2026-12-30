/**
 * Worker updates (SPEC §4.16, §5.8): the real coordinator, signing tool, worker and `schwartz-worker`
 * command, over small repositories made here. Their install.sh is a stand-in that puts the real
 * launcher.sh around this checkout's worker, with a line of its own; join-linux builds a real one. In
 * approve mode the machines are like a Mac, without containers; in automatic mode they are like Linux.
 */
import { execFile } from "node:child_process"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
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
import { afterAll, beforeAll, onTestFinished } from "vitest"
import {
  type Proc,
  ROOT,
  type Scenario,
  spawnCommand,
  startScenario,
  waitFor,
} from "../src/harness.ts"
import { jobState, updateStatus } from "../src/queries.ts"

export const run = promisify(execFile)

export let s: Scenario
let close: (() => Promise<void>) | undefined
beforeAll(async () => {
  ;({ scenario: s, close } = await startScenario({ acceptSeconds: 60, leaseSeconds: 30 }))
})
afterAll(() => close?.())

/** Writes the command as the real install.sh does. `flavor.sh` is what differs between versions. */
export const INSTALL = `#!/bin/sh
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
command=\${SCHWARTZ_COMMAND:-$TEST_BIN/schwartz-worker}
echo "installed $SCHWARTZ_COMMIT" >> "$TEST_DATA/ran"
{
  echo '#!/bin/sh'
  echo "self='$TEST_BIN/schwartz-worker' data='$TEST_DATA' root='${ROOT}' node='${process.execPath}'"
  echo "commit='$SCHWARTZ_COMMIT' update='\${SCHWARTZ_UPDATE:-}' repo='$SCHWARTZ_REPO'"
  echo "engine='\${TEST_ENGINE:-}' gpus='' image='schwartz-worker' variant='' path='$PATH' host='1'"
  cat "$here/flavor.sh" '${ROOT}apps/worker/launcher.sh'
} > "$command.tmp"
chmod 755 "$command.tmp"
mv "$command.tmp" "$command"
`

/**
 * Stands in for Docker, so that the way of Linux is tried without it: an image is a directory with the
 * update's files, and a container a process here, over which `flavor.sh` of its version has the say, as
 * it has on a Mac over the command. `build.sh` is what the build runs into. update-docker.test.ts has
 * the real one.
 */
const ENGINE = `#!/bin/sh
images="$TEST_DATA/images"
case "$1 $2" in
  'container inspect') [ ! -e "$TEST_DATA/guard" ] || echo true ;;
  'image inspect') [ -d "$images/$3" ] ;;
  'image rm') rm -rf "\${images:?}/\${3:?}" ;;
  'rm --force') rm -rf "\${images:?}/building" ;;
  'commit '*) mv "$images/building" "$images/$3" ;;
  'run --detach') touch "$TEST_DATA/guard" ;;
  'run '*)
    case "$*" in *schwartz-worker-build*)
      mkdir -p "$images/building" && tar -xf - -C "$images/building"
      [ ! -e "$images/building/build.sh" ] || exec sh "$images/building/build.sh"
      exit ;;
    esac
    image=''
    while case "$1" in */src/main.ts) false ;; esac; do image=$1; shift; done
    shift
    [ ! -e "$images/$image/flavor.sh" ] || . "$images/$image/flavor.sh"
    exec '${process.execPath}' '${ROOT}apps/worker/src/main.ts' "$@" ;;
esac
`

/** A repository for the owner to release from, and the node's, made from it. */
export const repository = async (name: string, format = "sha1") => {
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
    "apps/worker/host": "1\n",
    "flavor.sh": "",
  })
  return { dir, git, commit, first, node: await s.hostCode(dir) }
}
export type Repository = Awaited<ReturnType<typeof repository>>

export const tool = async (cwd: string, ...args: Array<string>) =>
  JSON.parse(
    (await run(process.execPath, [join(ROOT, "tools/update/src/main.ts"), ...args], { cwd }))
      .stdout,
  )
/** A key that the node does not know. */
export const newKey = async (name: string): Promise<{ file: string; releaseKey: string }> => {
  const file = join(s.dir, `${name}.key`)
  return { file, ...(await tool(s.dir, "keygen", file)) }
}
/** Releases a commit, as the owner does. */
export const publish = (repo: Repository, key: { file: string }, commit = "HEAD") =>
  tool(repo.dir, "release", repo.node, "--key", key.file, commit) as Promise<{
    id: string
    commit: string
    bundle: string
  }>
/** Pushes a release that the tool would not make, and the code with it. */
export const push = async (repo: Repository, update: object, bundle: Uint8Array) => {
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
export const offered = async () => {
  const response = await fetch(`${s.coordinatorUrl}/updates/update.json`)
  return response.status === 404 ? null : ((await response.json()) as Update)
}
export const offeredBundle = async ({ bundle }: { bundle: string }) =>
  new Uint8Array(await (await fetch(`${s.coordinatorUrl}/updates/${bundle}.bundle`)).arrayBuffer())
/** Signs a commit that the tool refuses to sign. */
export const publishByHand = async (
  repo: Repository,
  key: { file: string; releaseKey: string },
) => {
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
export const inFront = async (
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
export const snapshot = async (dir: string) => {
  const files = (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((f) => f.isFile() && !/lock|^restart$/.test(f.name))
    .map((f) => join(f.parentPath, f.name))
  return Object.fromEntries(
    await Promise.all(files.sort().map(async (f) => [f, await readFile(f, "utf8")] as const)),
  )
}

/** An enrolled machine with `repo`'s first commit installed by hand, and a service manager. */
export const machine = async (name: string, repo: Repository, extra: NodeJS.ProcessEnv = {}) => {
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
    RUNTIME: "fake",
    ...extra,
  }
  await run("sh", [join(repo.dir, "apps/worker/install.sh")], {
    env: { ...env, SCHWARTZ_COMMIT: repo.first, SCHWARTZ_REPO: join(repo.dir, ".git") },
  })
  // As `join` leaves it.
  await mkdir(join(data, "update"), { recursive: true })
  await writeFile(
    join(data, "update/node"),
    `${env.COORDINATOR_URL} ${env.COORDINATOR_PUBLIC_KEY}\n`,
  )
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
  /** What systemd does with `Restart=always`. `more` is for the environment. */
  const service = (more: NodeJS.ProcessEnv = {}) => {
    let current: Proc | undefined
    let stopping = false
    const loop = (async () => {
      while (!stopping) {
        current = spawnCommand(join(bin, "schwartz-worker"), ["run"], { ...env, ...more })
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
  /**
   * Waits until the worker has asked the node for an update three times more, and said so. By then it
   * has done what it was going to do about the one that is offered, on a machine of any speed.
   */
  const asksAgain = async () => {
    for (let times = 0; times < 3; times++) {
      const last = (await status())?.signedAt
      await waitFor(`${name} to ask again`, async () => (await status())?.signedAt !== last)
    }
  }
  const ran = () => readFile(join(data, "ran"), "utf8")
  return { home, data, id, command, commandWith, ok, service, status, reaches, asksAgain, ran }
}

export const accepted = (jobId: string) =>
  waitFor("the job to be accepted", async () => (await jobState(s, jobId)).state === "accepted")

/** A machine that takes what `key` signs. Only Linux can (SPEC §4.16). */
export const automatic = async (name: string, repo: Repository, extra: NodeJS.ProcessEnv = {}) => {
  const key = s.releaseKey
  const engine = join(s.dir, "engine")
  await writeFile(engine, ENGINE, { mode: 0o755 })
  const it = await machine(name, repo, { TEST_ENGINE: engine, ...extra })
  await it.ok("update", "trust", key.releaseKey)
  await it.ok("update", "mode", "automatic")
  return { ...it, key }
}
