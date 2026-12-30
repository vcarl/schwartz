/**
 * docs/NODE.md, followed literally on this machine: "First start" and the example files must lead to
 * an accepted result, and "Back up" and "Restore" to a node that comes back on a machine without one. The commands come from the file itself, so a
 * step that is wrong or missing fails here. Only names, ports and directories are replaced, so that it
 * runs beside anything else.
 */
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { digestBytes, digestOf } from "@schwartz/contracts"
import { FAKE_RUNTIME, fakeModelSpec } from "@schwartz/contracts/fixtures"
import { afterAll, expect, it } from "vitest"
import { freePort, type Proc, ROOT, spawnCommand, waitFor } from "../src/harness.ts"
import { docker } from "../src/join-guide.ts"

const GUIDE = "docs/NODE.md"
const ID = `schwartz-e2e-${randomUUID().slice(0, 8)}`

let scratch = ""
const running: Array<Proc> = []
const stop = async (...procs: ReadonlyArray<Proc>) => {
  for (const { child } of procs) child.kill("SIGTERM")
  await Promise.all(procs.map((p) => p.exited))
}
const removeStorage = async (volumes: boolean) => {
  for (const name of [`${ID}-postgres`, `${ID}-s3`]) {
    await docker("rm", "-f", name).catch(() => "")
    if (volumes) await docker("volume", "rm", "-f", name).catch(() => "")
  }
}
afterAll(async () => {
  await stop(...running)
  await removeStorage(true)
  if (scratch !== "") await rm(scratch, { recursive: true, force: true })
})

it("its first start takes a job to a receipt, and its backup brings the node back", async () => {
  scratch = await mkdtemp(join(tmpdir(), "schwartz-node-"))
  const [port, pgPort, s3Port] = [await freePort(), await freePort(), await freePort()]
  let guide = await readFile(join(ROOT, GUIDE), "utf8")
  for (const [theirs, ours] of [
    ["schwartz-postgres", `${ID}-postgres`],
    ["schwartz-s3", `${ID}-s3`],
    ["127.0.0.1:5432", `127.0.0.1:${pgPort}`],
    ["127.0.0.1:9000", `127.0.0.1:${s3Port}`],
    ["PORT=8080", `PORT=${port}`],
    ["$HOME/schwartz-node", join(scratch, "node")],
    ["~/schwartz-node", join(scratch, "node")],
    ["~/schwartz-backup", join(scratch, "backup")],
  ] as const) {
    if (!guide.includes(theirs)) throw new Error(`${GUIDE} no longer says ${theirs}`)
    guide = guide.replaceAll(theirs, ours)
  }
  /** The fenced blocks of one language under a heading. */
  const blocks = (title: string, language: string): Array<string> => {
    const [, section] = guide.split(new RegExp(`^#{2,3} ${title}$`, "m"))
    if (section === undefined) throw new Error(`${GUIDE} has no heading "${title}"`)
    const own = section.split(/^#{2,3} /m)[0] ?? ""
    return [...own.matchAll(/^```(\w+)\n(.*?)^```$/gms)].flatMap(([, is, text]) =>
      is === language && text !== undefined ? [text] : [],
    )
  }
  const block = (title: string, language: string, index = 0): string => {
    const found = blocks(title, language)[index]
    if (found === undefined) throw new Error(`${GUIDE}: no ${language} block ${index} in ${title}`)
    return found
  }

  // The checkout that the guide starts from.
  const checkout = join(scratch, "schwartz")
  const terminal = (script: string, cwd = checkout): Proc => {
    // The runner's own settings must not stand in for one that the guide forgot.
    const { DATABASE_URL: _, S3_ENDPOINT: _s, ORIGIN: _o, ...env } = process.env
    const proc = spawnCommand("sh", ["-ec", `cd '${cwd}'\n${script}`], env)
    running.push(proc)
    return proc
  }
  const ok = async (script: string, cwd = checkout): Promise<string> => {
    const proc = terminal(script, cwd)
    const code = await proc.exited
    if (code !== 0) throw new Error(`${script}\nexited ${code}\n${proc.stdout()}\n${proc.stderr()}`)
    return proc.stdout()
  }
  await ok(`git clone --quiet '${ROOT}' schwartz`, scratch)

  // Each command that stays, or that the guide wants in another terminal, gets one.
  const settings = block("First start", "sh", 1).split("\n")[0] ?? ""
  const [first = "", storage = "", install = "", start = ""] = blocks("First start", "sh")
  await ok(first)
  await ok(storage)
  await ok(`${settings}\n${install}`)
  const commands = start.split("\n").filter((l) => l.startsWith("node "))
  const inOrder = async (): Promise<Array<Proc>> => {
    const procs: Array<Proc> = []
    for (const command of commands.filter((c) => !c.includes(" invite "))) {
      const proc = terminal(`${settings}\nexec ${command.replace(/ +#.*/, "")}`)
      procs.push(proc)
      if (command.includes(" serve"))
        await waitFor("the coordinator to listen", async () => {
          if (proc.child.exitCode !== null) throw new Error(proc.stderr())
          return proc.stdout().includes('"listening"')
        })
    }
    return procs
  }
  let services = await inOrder()
  const cli = async (args: string) =>
    JSON.parse(await ok(`${settings}\nnode services/coordinator/src/main.ts ${args}`))
  const origin = `http://localhost:${port}`
  const invite = commands.find((c) => c.includes(" invite "))?.split("main.ts ")[1] ?? "none"
  expect((await cli(invite.replace(/ +#.*/, ""))).link).toMatch(`${origin}/#/sign-up/`)
  expect(await (await fetch(origin)).text()).toContain("<script")

  // The example files, for a machine that runs no model.
  const example = join(scratch, "example")
  await mkdir(example)
  const write = async (name: string, value: unknown) => {
    await writeFile(join(example, name), JSON.stringify(value))
    return `'${join(example, name)}'`
  }
  const theirSpec = JSON.parse(block("A model", "json"))
  const theirSources = JSON.parse(block("A model", "json", 1))
  await cli(
    `model add ${await write("theirs.json", theirSpec)} --sources ${await write("sources.json", theirSources)}`,
  )
  await cli(`runtime add fake ${FAKE_RUNTIME.artifactDigest}`)
  const { modelSpecDigest } = await cli(`model add ${await write("spec.json", fakeModelSpec)}`)
  const job = { ...JSON.parse(block("A job", "json")), modelSpecDigest }
  const { publicKey } = await cli("migrate")
  const worker = [
    `export COORDINATOR_URL='${origin}' COORDINATOR_PUBLIC_KEY='${publicKey}' POLL_SECONDS=1`,
    `export RUNTIME=fake WORKER_HOME='${join(scratch, "worker")}'`,
    // In place of the shell, which would not pass on the signal to stop.
    "exec node apps/worker/src/main.ts",
  ].join("\n")
  const request = JSON.parse(await ok(`mkdir '${join(scratch, "worker")}'\n${worker} init`))
  await cli(`enroll ${await write("request.json", request)} --operator tester`)
  const work = terminal(`${worker} run`)

  const { jobId } = await cli(`job add ${await write("job.json", job)}`)
  const done = await waitFor("an accepted receipt", async () => {
    const shown = await cli(`job show ${jobId}`)
    return shown.state === "accepted" && shown
  }).catch((e) => {
    throw new Error(`${e.message}\n${[...services, work].map((p) => p.stderr()).join("\n---\n")}`)
  })
  expect(done).toMatchObject({ receipts: [{ verdict: "accepted" }] })
  // The answers, as the guide gets them from the store.
  const { resultDigest } = done.receipts[0]
  const fetchAnswers = `${settings}\n${block("The answers", "sh").replace("<resultDigest>", resultDigest)}\ncat result.jsonl`
  const answers = await ok(fetchAnswers, example)
  expect(digestBytes(new TextEncoder().encode(answers))).toBe(resultDigest)
  const [, ...lines] = answers.trimEnd().split("\n")
  expect(new Set(lines.map((line) => JSON.parse(line).inputDigest))).toEqual(
    new Set(job.items.map((item: { input: unknown }) => digestOf(item.input))),
  )
  await stop(work, ...services)

  // New containers on the same volumes hold what the old ones did.
  await removeStorage(false)
  await ok(storage)
  expect(await cli(`job show ${jobId}`)).toEqual(done)

  // Two backups. Between them there is another job, and main moves on; git then packs its refs, so
  // that a copy laid over the first one would keep the old main.
  const backUp = block("Back up", "sh")
  await ok(backUp)
  const later = await cli(
    `job add ${await write("later.json", { ...job, requesterReference: "later" })}`,
  )
  const repository = join(scratch, "node", "repository.git")
  const main = (
    await ok(`cd '${repository}'
new=$(git -c user.name=Owner -c user.email=owner@example.org commit-tree -p main -m later main^{tree})
git update-ref refs/heads/main "$new"
git pack-refs --all
echo "$new"`)
  ).trim()
  // A backup is named after the second it began in, and refuses to share that with another.
  await ok(`sleep 1\n${backUp}`)

  // Another machine, with nothing but the second backup.
  await removeStorage(true)
  await rm(join(scratch, "node"), { recursive: true })
  await rm(checkout, { recursive: true })
  const [, second, ...others] = (await readdir(join(scratch, "backup"))).sort()
  if (second === undefined || others.length > 0) throw new Error("expected two backups")
  const [files = "", data = ""] = blocks("Restore", "sh")
  const named = files.replace("BACKUP", second)
  if (named === files) throw new Error(`${GUIDE} no longer says BACKUP`)
  await ok(named, scratch)
  expect((await ok(`git -C '${repository}' rev-parse main`)).trim()).toBe(main)
  await ok(storage)
  await ok(`${named.split("\n")[0]}\n${data}`)
  services = await inOrder()
  expect(await cli(`job show ${jobId}`)).toEqual(done)
  expect(await cli(`job show ${later.jobId}`)).toMatchObject({ state: "queued" })
  expect(await (await fetch(origin)).text()).toContain("<script")
  expect(await ok(fetchAnswers, example)).toBe(answers)
}, 900_000)
