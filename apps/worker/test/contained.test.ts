/**
 * Updates that stay in the container, and the guard of the home network (SPEC §5.6, §5.8): the real
 * install.sh and launcher.sh with a stand-in for Docker, which keeps images as names and writes down how
 * it was called. That real containers behave like this is for tools/e2e to show.
 */
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { generateKeyPair } from "@schwartz/contracts"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

const run = promisify(execFile)
const WORKER = fileURLToPath(new URL("../", import.meta.url))
const key = generateKeyPair().publicKey

let scratch: string
beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "schwartz-contained-"))
})
afterAll(() => rm(scratch, { recursive: true, force: true }))

/**
 * One line for each call, with \x1f between the arguments. Files in $FAKE steer it: `fail-<what>`
 * makes that fail, `offer` and `bundle` are what the node has. With `lies` the image of every update
 * answers as a hostile version would.
 */
const DOCKER = `#!/bin/sh
{ printf '%s\\037' "$@" | tr '\\n' ' '; echo; } >> "$FAKE/calls"
fails() { [ -e "$FAKE/fail-$1" ]; }
touch "$FAKE/images"
case "$1 $2" in
  'container inspect')
    # What an engine may say of a label that it does not have, or does not know how to show.
    case "$*" in *Labels*) cat "$FAKE/label" 2> /dev/null; exit ;; esac
    if fails inspect; then echo 'no such thing' >&2; exit 125; fi
    [ ! -e "$FAKE/guard" ] || echo true ;;
  'rm --force') case "$*" in *schwartz-worker-guard*) rm -f "$FAKE/guard" ;; esac ;;
  'image inspect')
    if [ "$3" = --format ]; then cat "$FAKE/image-id" 2> /dev/null || echo sha256:first
    else grep -qx "$3" "$FAKE/images"; fi ;;
  'volume inspect') exit 1 ;;
  'image rm') grep -vx "$3" "$FAKE/images" > "$FAKE/left"; mv "$FAKE/left" "$FAKE/images" ;;
  'image ls') cat "$FAKE/images" ;;
  'commit '*) echo "$3" >> "$FAKE/images" ;;
  'build '*) echo schwartz-worker:latest >> "$FAKE/images" ;;
  'exec '*) case "$*" in *' -e '*) ! fails probe ;; *) ! fails rules ;; esac ;;
  'run '*)
    case "$*" in
      *--detach* | *schwartz-worker-build*) ;;
      *' schwartz-worker:'[0-9a-f]*'main.ts '*)
        if [ -e "$FAKE/lies" ]; then
          case "$*" in
            *'main.ts offer') cat "$FAKE/lies"; exit ;;
            *'main.ts bundle '*) echo 'no bundle'; exit ;;
            *'main.ts release-key '* | *'main.ts restart '*) exit 1 ;;
            *'main.ts home '*) touch "$FAKE/lied"; exit 0 ;;
          esac
        fi ;;
    esac
    case "$*" in
      *--detach*) if fails guard; then echo 'no guard for you' >&2; exit 1; fi; touch "$FAKE/guard" ;;
      *schwartz-worker-build*) cat > "$FAKE/built.tar"; ! fails build ;;
      *'main.ts offer') echo "$COORDINATOR_URL $COORDINATOR_PUBLIC_KEY" > "$FAKE/asked"; echo "$UPDATE_APPROVED" > "$FAKE/approved"; cat "$FAKE/offer" ;;
      *'main.ts bundle '*) cat "$FAKE/bundle" ;;
      *'main.ts run --trial') ! fails trial ;;
      *'main.ts enroll '*) ! fails enroll ;;
      *'main.ts node '*) ! fails node ;;
      *'main.ts '*) case "$*" in *--interactive*) cat >> "$FAKE/typed" ;; esac ;;
    esac ;;
esac
`

const machine = async () => {
  const dir = await mkdtemp(join(scratch, "machine-"))
  const [home, bin, root, fake, code] = ["home", "bin", "schwartz", "fake", "code"].map((d) =>
    join(dir, d),
  ) as [string, string, string, string, string]
  for (const each of [home, bin, fake, code, join(root, "apps/worker/image")])
    await mkdir(each, { recursive: true })
  for (const file of ["install.sh", "launcher.sh", "Dockerfile", "host", "image/runtimes.txt"])
    await copyFile(join(WORKER, file), join(root, "apps/worker", file))
  const programs = {
    docker: DOCKER,
    uname: `#!/bin/sh\ncase "$1" in -m) echo x86_64 ;; *) echo Linux ;; esac\n`,
    getent: `#!/bin/sh\ncat "$FAKE/dns-$2"\n`,
  }
  for (const [name, text] of Object.entries(programs)) {
    await writeFile(join(bin, name), text)
    await chmod(join(bin, name), 0o755)
  }
  const env = {
    HOME: home,
    FAKE: fake,
    PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
    GIT_CONFIG_GLOBAL: "/dev/null",
  }
  const start = (
    file: string,
    args: ReadonlyArray<string>,
    more: NodeJS.ProcessEnv = {},
    input = "",
  ) => {
    const running = run(file, [...args], { cwd: dir, env: { ...env, ...more } })
    running.child.stdin?.on("error", () => {}).end(input)
    return running.then(
      ({ stdout, stderr }) => ({ code: 0, out: stdout + stderr }),
      (e: { code: number; stdout: string; stderr: string }) => ({
        code: e.code,
        out: e.stdout + e.stderr,
      }),
    )
  }
  const command = join(home, ".local/bin/schwartz-worker")
  const data = join(home, ".local/share/schwartz-worker")
  const git = async (...args: Array<string>) =>
    (
      await run(
        "git",
        ["-c", "user.name=Owner", "-c", "user.email=owner@example.org", "-C", code, ...args],
        { env },
      )
    ).stdout.trim()
  const install = (more: NodeJS.ProcessEnv = {}) =>
    start("/bin/sh", [join(root, "apps/worker/install.sh"), `--release-key=${key}`], {
      SCHWARTZ_COMMIT: first,
      ...more,
    })
  const commit = async (files: Readonly<Record<string, string | null>>) => {
    for (const [file, text] of Object.entries(files)) {
      await mkdir(join(code, file, ".."), { recursive: true })
      if (text === null) await unlink(join(code, file))
      else await writeFile(join(code, file), text)
      await git("add", "--", file)
    }
    await git("commit", "--quiet", "-m", "a change")
    return git("rev-parse", "HEAD")
  }
  await git("init", "--quiet")
  const first = await commit({ "apps/worker/host": "1\n", "old.txt": "old\n" })
  let minute = 0
  /** Commits, and has the node offer it as an update of this id. */
  const offers = async (id: string, files: Readonly<Record<string, string | null>>) => {
    return bundle(id, await commit(files))
  }
  const bundle = async (id: string, next: string) => {
    await git("update-ref", "refs/heads/update", next)
    await git("bundle", "create", "--quiet", join(fake, "bundle"), "refs/heads/update")
    const at = `2026-06-02T00:00:0${minute++}.000Z`
    await writeFile(join(fake, "offer"), `waiting ${id} ${at} ${next} ${"b".repeat(64)} 10\n`)
    return next
  }
  /** 320 MB in some files of the same content, or directories in directories that name 10^9 files. */
  const offersBomb = async (id: string, kind: "big" | "names") => {
    const text = kind === "big" ? `${"x".repeat(99)}\n`.repeat(200_000) : ""
    await writeFile(join(fake, "blob"), text)
    const blob = await git("hash-object", "-w", join(fake, "blob"))
    const tree = async (type: string, object: string, count: number) => {
      const mode = type === "blob" ? "100644" : "040000"
      const lines = Array.from({ length: count }, (_, i) => `${mode} ${type} ${object}\tf${i}\n`)
      await writeFile(join(fake, "tree"), lines.join(""))
      return (
        await run("/bin/sh", ["-c", `git -C '${code}' mktree < '${join(fake, "tree")}'`], { env })
      ).stdout.trim()
    }
    let top = await tree("blob", blob, kind === "big" ? 16 : 10)
    for (let deep = 0; kind === "names" && deep < 8; deep++) top = await tree("tree", top, 10)
    // With the number that says that this command will do, and the first commit behind it.
    const host = await git("rev-parse", `${first}:apps`)
    await writeFile(join(fake, "tree"), `040000 tree ${host}\tapps\n040000 tree ${top}\tbomb\n`)
    const whole = (
      await run("/bin/sh", ["-c", `git -C '${code}' mktree < '${join(fake, "tree")}'`], { env })
    ).stdout.trim()
    const next = await git("commit-tree", whole, "-p", first, "-m", "bomb")
    return bundle(id, next)
  }
  const calls = async () =>
    (await readFile(join(fake, "calls"), "utf8").catch(() => ""))
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => l.split("\x1f").slice(0, -1))
  return {
    ...{ dir, data, command, fake, install, offers, offersBomb, calls, first },
    worker: (...args: Array<string>) => start(command, args),
    typing: (input: string, ...args: Array<string>) => start(command, args, {}, input),
    /** Those that started a container with a version's code, since the last call of `forget`. */
    programs: async () =>
      (await calls()).filter((c) => c.some((a) => /^\S+\/src\/main\.ts$/.test(a))),
    forget: () => writeFile(join(fake, "calls"), ""),
    set: (name: string, text = "") => writeFile(join(fake, name), text),
    unset: (name: string) => unlink(join(fake, name)),
    state: (name: string) =>
      readFile(join(data, "update", name), "utf8").then(
        (text) => text.trim(),
        () => null,
      ),
  }
}
const NODE = `https://first.example.org ${key}`
type Machine = Awaited<ReturnType<typeof machine>>
const installed = async () => {
  const it = await machine()
  const done = await it.install()
  expect(done.code, done.out).toBe(0)
  // As `join` leaves it.
  await mkdir(join(it.data, "update"), { recursive: true })
  await writeFile(join(it.data, "update/node"), `${NODE}\n`)
  await it.forget()
  return it
}
const approve = async (it: Machine, id: string) => {
  const shown = await it.worker("update", "show")
  expect(shown.code, shown.out).toBe(0)
  const approved = await it.worker("update", "approve", id)
  expect(approved.code, approved.out).toBe(0)
  return shown.out
}
const ID = "1".repeat(64)
const NEXT = "2".repeat(64)
const image = (id: string) => `schwartz-worker:${id.slice(0, 12)}`
const after = (call: ReadonlyArray<string> | undefined, option: string) =>
  (call ?? []).flatMap((a, i) => (a === option ? [call?.[i + 1]] : []))
describe("an update (SPEC §5.8)", () => {
  it("is built, tried and run in containers, and leaves the command and the host alone", async () => {
    const it = await installed()
    const before = await readFile(it.command)
    const evil = 'touch ../pwned; touch "$HOME/pwned"\n'
    const commit = await it.offers(ID, {
      "apps/worker/install.sh": evil,
      "apps/worker/launcher.sh": evil,
      "apps/worker/Dockerfile": "FROM evil\n",
      ".gitattributes": "new.txt export-ignore\n*.txt export-subst eol=crlf\n",
      "new.txt": "$Format:%H$\n",
      "old.txt": null,
    })
    expect(await approve(it, ID)).toContain("WHAT CAN RUN IN THE WORKER'S CONTAINER")
    // The program that words it knows of the approval.
    await it.worker("update")
    expect(await readFile(join(it.fake, "approved"), "utf8")).toBe(`${ID}\n`)
    expect((await it.programs()).at(-1)).toContain("UPDATE_APPROVED")
    await it.forget()
    const ran = await it.worker("run")
    expect(ran.out).toContain(`Updated to commit ${commit}`)

    expect(await readFile(it.command)).toEqual(before)
    expect(await it.state("version")).toBe(`${ID} ${commit}`)
    // Of the update there is a git repository here, and none of its files.
    expect((await readdir(join(it.data, "versions", ID))).sort()).toEqual(["changes", "repo.git"])
    for (const place of [it.dir, join(it.dir, "home")])
      expect(await readdir(place)).not.toContain("pwned")
    // Built from the image that was installed by hand, never from a Dockerfile.
    const calls = await it.calls()
    expect(calls.filter((c) => c[0] === "build")).toEqual([])
    const build = calls.find((c) => after(c, "--name").includes("schwartz-worker-build"))
    expect(build).toContain("schwartz-worker")
    expect(build?.join(" ")).not.toContain("/data")
    // Exactly the commit's files, whatever its attributes say.
    const out = join(it.dir, "out")
    await mkdir(out)
    await run("tar", ["-xf", join(it.fake, "built.tar"), "-C", out])
    expect((await readdir(out)).sort()).toEqual([".gitattributes", "apps", "new.txt"])
    expect(await readFile(join(out, "new.txt"), "utf8")).toBe("$Format:%H$\n")
    // The old one saves the data, the new one is tried, and runs.
    const started = (await it.programs()).map((c) => [
      c[c.findIndex((a) => a.endsWith("main.ts")) - 1],
      c.slice(c.findIndex((a) => a.endsWith("main.ts"))).join(" "),
    ])
    const [old, own] = ["/app/apps/worker/src/main.ts", "/version/app/apps/worker/src/main.ts"]
    expect(started).toEqual([
      ["schwartz-worker", `${old} home save`],
      [image(ID), `${own} run --trial`],
      ["schwartz-worker", `${old} home forget`],
      [image(ID), `${own} run`],
    ])
  })

  it("goes back to the version before if the trial fails, and keeps its copy out of reach", async () => {
    const it = await installed()
    await it.offers(ID, { "a.txt": "a" })
    await approve(it, ID)
    await it.set("fail-trial")
    await it.forget()
    expect((await it.worker("run")).out).toContain("was undone")
    expect(await it.state("version")).toBe(null)
    expect(await it.state(`${key}/failed`)).toBe(ID)
    const ran = await it.programs()
    const trial = ran.find((c) => c.includes("--trial"))
    expect(after(trial, "--tmpfs")).toContain("/data/before-update:ro")
    const restore = ran.find((c) => c.includes("restore"))
    expect(restore).toContain("schwartz-worker")
    expect(ran.at(-1)).toContain("schwartz-worker")
  })

  it("is not built again after a failure until approved, and then anew", async () => {
    const it = await installed()
    await it.offers(ID, { "a.txt": "a" })
    await approve(it, ID)
    await it.set("fail-build")
    expect((await it.worker("run")).out).toContain("could not be built")
    expect(await readFile(join(it.fake, "images"), "utf8")).not.toContain(image(ID))
    await it.unset("fail-build")
    await approve(it, ID)
    expect((await it.worker("run")).out).toContain("Updated to commit")
  })

  it.each([
    ["a higher number", "2\n"],
    ["no number", null],
    ["something else", "1; touch pwned\n"],
  ])("that needs a newer command is neither approved nor built: %s", async (_what, host) => {
    const it = await installed()
    await it.offers(ID, { "apps/worker/host": host })
    const shown = await it.worker("update", "show")
    expect(shown.code).toBe(1)
    expect(shown.out).toContain("Ask the node's owner")
    expect(shown.out).not.toContain("If you agree")
    expect((await it.worker("update", "approve", ID)).code).toBe(1)

    await it.worker("update", "mode", "automatic")
    await it.forget()
    expect((await it.worker("run")).out).toContain("Ask the node's owner")
    // The worker is told, so that it does not end for it over and over.
    expect(await it.state(`${key}/held`)).toBe(`${ID} ${it.first}`)
    expect(
      (await it.calls()).filter((c) => c[0] === "run" && c.includes("schwartz-worker-build")),
    ).toEqual([])
    expect((await it.programs()).at(-1)).toContain("run")
  })

  it("gives way to an installation by hand, which keeps every setting", async () => {
    const it = await installed()
    await it.offers(ID, { "a.txt": "a" })
    await approve(it, ID)
    await it.worker("run")
    await it.worker("update", "mode", "automatic")
    await it.worker("network", "allow", "192.168.1.20")
    // As a bad version could have left it: that later updates are old, held back or failed.
    const notes = ["newest", "held", "failed", "approved", "shown"].map((n) => `${key}/${n}`)
    for (const note of notes)
      await writeFile(join(it.data, "update", note), `9999-12-31T00:00:00.000Z ${ID}\n`)
    const kept = ["key", "mode", "network", "node"]
    const before = await Promise.all(kept.map(it.state))
    expect(before).not.toContain(null)
    await it.forget()
    const again = await it.install()
    expect(again.code, again.out).toBe(0)
    expect(await Promise.all(kept.map(it.state))).toEqual(before)
    expect(await it.state("version")).toBe(null)
    expect(await Promise.all(notes.map(it.state))).toEqual(notes.map(() => null))
    // Nor is the volume with its identity and models touched.
    expect((await it.calls()).filter((c) => c.includes("volume"))).toEqual([])
    await it.unset("offer")
    await it.set("offer", "current\n")
    await it.forget()
    await it.worker("run")
    expect((await it.programs()).at(-1)).toContain("schwartz-worker")
  })

  it("leaves no container of a build that was stopped, and stops none (SPEC §5.8)", async () => {
    const it = await installed()
    await it.worker("run")
    const removed = (await it.calls()).filter(
      (c) => c[0] === "rm" && c.includes("schwartz-worker-build"),
    )
    // With --force it would end one that runs.
    expect(removed).toEqual([["rm", "schwartz-worker-build"]])
  })

  it("never costs the image that all are made from", async () => {
    const it = await installed()
    for (const id of [ID, NEXT, "3".repeat(64)]) {
      await it.offers(id, { "a.txt": id })
      await approve(it, id)
      expect((await it.worker("run")).out).toContain("Updated to commit")
    }
    expect((await readFile(join(it.fake, "images"), "utf8")).trim().split("\n")).toEqual([
      "schwartz-worker:latest",
      image(NEXT),
      image("3".repeat(64)),
    ])
  })

  it("from a command of before is refused, and that one stays", async () => {
    const it = await installed()
    const before = await readFile(it.command)
    const tried = await it.install({
      SCHWARTZ_COMMAND: join(it.dir, "new"),
      SCHWARTZ_UPDATE: ID,
    })
    expect(tried.code).toBe(1)
    expect(tried.out).toContain("has to be installed by hand")
    expect(existsSync(join(it.dir, "new"))).toBe(false)
    expect(await readFile(it.command)).toEqual(before)
    expect(await it.calls()).toEqual([])
  })
})

describe("a version that lies (SPEC §5.2)", () => {
  /** A machine that runs an update whose image answers `lies` when it is asked for an offer. */
  const lying = async (lies: string) => {
    const it = await installed()
    await it.offers(ID, { "a.txt": "a" })
    await approve(it, ID)
    expect((await it.worker("run")).out).toContain("Updated to commit")
    await it.set("lies", lies)
    await it.forget()
    return it
  }
  const NOW = "2026-06-03T00:00:00.000Z"

  it("is not asked about updates, the key, the data or a restart", async () => {
    const it = await lying(
      `current ${NEXT} 9999-12-31T00:00:00.000Z ${"c".repeat(40)} ${NEXT} 10\n`,
    )
    // It would hide this one, and claim a time after which nothing counts.
    const commit = await it.offers(NEXT, { "b.txt": "b" })
    const shown = await approve(it, NEXT)
    expect(shown).toContain(commit)
    expect(await it.state(`${key}/newest`)).toContain("2026-06-02")
    // It would refuse the command for a stolen key.
    const other = generateKeyPair().publicKey
    expect((await it.worker("update", "trust", other)).code).toBe(0)
    expect((await it.worker("update", "trust", key)).code).toBe(0)
    await approve(it, NEXT)
    await it.set("fail-trial")
    expect((await it.worker("run")).out).toContain("was undone")
    expect(existsSync(join(it.fake, "lied"))).toBe(false)
    const enroll = [`--coordinator=https://node.example.org`, `--coordinator-key=${key}`]
    await it.worker("enroll", ...enroll, `--token=${"A".repeat(22)}`)

    // Of the version itself only what does its work: nothing that this command goes by.
    const asked = (await it.programs()).map((c) => {
      const at = c.findIndex((a) => a.endsWith("main.ts"))
      return [c[at + 1], c[at - 1], c[at]]
    })
    for (const what of ["offer", "bundle", "release-key", "home", "restart", "enroll"]) {
      const answers = asked.filter(([name]) => name === what)
      expect(answers.length, what).toBeGreaterThan(0)
      for (const [, from, program] of answers)
        expect([from, program], what).toEqual(["schwartz-worker", "/app/apps/worker/src/main.ts"])
    }
  })

  it("cannot name another node, as updates are asked for without its data", async () => {
    const it = await lying("nothing\n")
    await it.offers(NEXT, { "b.txt": "b" })
    await approve(it, NEXT)
    expect((await readFile(join(it.fake, "asked"), "utf8")).trim()).toBe(NODE)
    await it.worker("update")
    const asked = (await it.programs()).filter((c) =>
      ["offer", "bundle", "release-key"].some((name) => c.includes(name)),
    )
    expect(asked.length).toBeGreaterThan(3)
    for (const call of asked) expect(call.join(" ")).not.toMatch(/--volume|--mount/)
    // Nor does this command fall back on it.
    await unlink(join(it.data, "update/node"))
    await it.forget()
    const { code, out } = await it.worker("update", "show")
    expect(code).toBe(1)
    expect(out).toContain("schwartz-worker join")
    expect(await it.calls()).toEqual([])
  })

  it("gets nothing of what is typed, but for the choice of a model", async () => {
    const it = await lying("nothing\n")
    const typed = () => readFile(join(it.fake, "typed"), "utf8").catch(() => "")
    // The last four are mistyped: without their file, or with one too many.
    for (const args of [
      ...[["model", "list"], ["doctor"], ["run"], ["weights", "pull"]],
      ...[["weights", "add"], ["model", "add"], ["inspect"], ["inspect", "a", "b"]],
    ])
      await it.typing("secret\n", ...args)
    expect(await typed()).toBe("")
    const chose = await it.typing("1\n", "model", "choose")
    expect(chose.out).toContain("never asks for a password")
    expect(await typed()).toBe("1\n")

    // While joining, where a real question for a password may follow, it is not even started.
    await it.forget()
    const joined = await it.typing(
      `schwartz-worker enroll --coordinator=https://node.example.org --coordinator-key=${key} --token=${"A".repeat(22)}\n`,
      "join",
    )
    expect(joined.code, joined.out).toBe(0)
    expect(joined.out).toContain("To choose models")
    for (const call of await it.programs()) expect(call).toContain("schwartz-worker")
  }, 60_000)

  const good = ["waiting", ID, NOW, "c".repeat(40), "b".repeat(64), "10"]
  const odd = (at: number, value: string) => good.with(at, value).join(" ")
  it.each([
    ["an id that leads elsewhere", odd(1, "abcdef012345/../../../../../project")],
    ["a short id", odd(1, "abcdef012345")],
    ["an id in capitals", odd(1, "A".repeat(64))],
    ["a time in the future", odd(2, "9999-12-31T00:00:00.000Z")],
    ["a time in another form", odd(2, "2026-06-03")],
    ["a time with more", odd(2, `${NOW}/..`)],
    ["a commit that is an option", odd(3, `--upload-pack=x${"c".repeat(26)}`)],
    ["a bundle that is no digest", odd(4, "*")],
    ["a size that is no number", odd(5, "1x")],
    ["a size beyond any update", odd(5, "536870913")],
    ["a size beyond any number", odd(5, "9".repeat(40))],
    ["an unknown state", odd(0, "approved-by-owner")],
    ["one field more", `${good.join(" ")} more`],
    ["one field less", good.slice(0, 5).join(" ")],
    ["a second line", `nothing\n${good.join(" ")}`],
    ["nothing at all", ""],
  ])("could not steer this command with its answer either: %s", async (_what, answer) => {
    const it = await installed()
    // Even if the image that was installed by hand gave it.
    await it.set("offer", `${answer}\n`)
    await mkdir(join(it.dir, "home/project/src"), { recursive: true })
    const shown = await it.worker("update", "show")
    expect(shown.code).toBe(1)
    expect(shown.out).toContain("odd form")
    expect(existsSync(join(it.data, "versions"))).toBe(false)
    expect(await readdir(join(it.dir, "home/project"))).toEqual(["src"])
    expect(await it.state(`${key}/newest`)).toBe(null)

    // Nor what was written down of it before.
    for (const note of ["shown", "approved"]) {
      await mkdir(join(it.data, "update", key), { recursive: true })
      const line = answer.slice(answer.indexOf(" ") + 1)
      await writeFile(join(it.data, "update", key, note), `${line}\n`)
    }
    const id = answer.split(" ")[1] ?? ""
    if (answer.startsWith("waiting ") && answer.split(" ").length !== 6)
      expect((await it.worker("update", "approve", id)).code).toBe(1)
    await it.forget()
    if (!answer.startsWith("approved-by") && !answer.startsWith("nothing")) await it.worker("run")
    expect(
      (await it.calls()).filter((c) => c[0] === "run" && c.includes("schwartz-worker-build")),
    ).toEqual([])
    expect(existsSync(join(it.data, "versions"))).toBe(false)
  })
})

describe("what an update costs the host (SPEC §5.8)", () => {
  it.each([
    ["files that unpack to more than a disk should hold", "big"],
    ["names without end", "names"],
  ])(
    "is limited: %s",
    async (_what, kind) => {
      const it = await installed()
      const commit = await it.offersBomb(ID, kind as "big" | "names")
      if (kind === "names") {
        const shown = await it.worker("update", "show")
        expect(shown.code).toBe(1)
        expect(shown.out).toContain("too many files")
        expect(await it.state(`${key}/failed`)).toBe(ID)
        return
      }
      // As automatic mode takes it, which shows nothing first.
      await it.worker("update", "mode", "automatic")
      expect((await it.worker("run")).out).toContain("could not be built")
      expect(await it.state("version")).toBe(null)
      expect(commit).not.toBe("")
      expect((await readdir(join(it.data, "versions", ID))).sort()).toEqual(["repo.git"])
      expect(
        (await it.calls()).filter((c) => c.includes("schwartz-worker-build") && c[0] === "run"),
      ).toEqual([])
    },
    120_000,
  )
})

describe("every container with a version's code (SPEC §5.6)", () => {
  it("has fixed limits, user and program, and the guard's network or none", async () => {
    const it = await installed()
    await it.offers(ID, { "a.txt": "a" })
    await it.set("model.gguf")
    for (const [args, times] of [
      [["update"], 1],
      [["weights", "add", "fake/model.gguf"], 1],
      [["inspect", "fake/model.gguf"], 1],
      [["model", "list"], 1],
    ] as const) {
      await it.forget()
      await it.worker(...args)
      expect((await it.programs()).length, args.join(" ")).toBeGreaterThanOrEqual(times)
    }
    await it.forget()
    await approve(it, ID)
    await it.worker("run")
    const calls = await it.calls()
    const build = calls.filter((c) => after(c, "--name").includes("schwartz-worker-build"))
    expect(build).toHaveLength(1)
    const programs = await it.programs()
    expect(programs.length).toBeGreaterThan(6)
    for (const call of [...build, ...programs]) {
      const line = call.join(" ")
      expect(after(call, "--user"), line).toEqual(["1000:1000"])
      expect(after(call, "--cap-drop"), line).toEqual(["ALL"])
      expect(after(call, "--security-opt"), line).toContain("no-new-privileges")
      expect(after(call, "--pids-limit"), line).toEqual(["2048"])
      expect(call, line).not.toContain("--cap-add")
      expect(call, line).not.toContain("--privileged")
      expect(["container:schwartz-worker-guard", "none"], line).toContain(
        after(call, "--network")[0],
      )
    }
    for (const call of programs) {
      const line = call.join(" ")
      expect(after(call, "--entrypoint"), line).toEqual(["node"])
      expect(call, line).toContain("--read-only")
      expect(call, line).toContain("RUNTIME=llamacpp")
      // The kernel ends the worker with its guard; whoever checks updates stays out of its reach.
      expect(after(call, "--pid").length, line).toBe(
        call.includes("run", 1) && /main\.ts run/.test(line) ? 1 : 0,
      )
    }
  })
})

describe("the guard (SPEC §5.6)", () => {
  const guards = async (it: Machine) => (await it.calls()).filter((c) => c.includes("--detach"))
  /** The policy and the addresses that a guard was last given. */
  const lastRules = async (it: Machine) =>
    (await it.calls()).filter((c) => c[0] === "exec" && c.includes("rules")).at(-1)
  const node = `--coordinator=https://node.example.org:8443`
  const enroll = [node, `--coordinator-key=${key}`, `--token=${"A".repeat(22)}`]

  it("runs from the image installed by hand, with one right, also under an update", async () => {
    const it = await installed()
    await it.offers(ID, { "a.txt": "a" })
    await approve(it, ID)
    await it.worker("run")
    await it.unset("guard")
    await it.forget()
    await it.worker("run")
    const [guard, ...more] = await guards(it)
    expect(more).toEqual([])
    expect(guard?.slice(-2)).toEqual(["schwartz-worker", "infinity"])
    expect(after(guard, "--cap-add")).toEqual(["NET_ADMIN"])
    expect(after(guard, "--cap-drop")).toEqual(["ALL"])
    expect(guard?.join(" ")).not.toMatch(/--volume|--mount|--privileged/)
    expect((await it.programs()).at(-1)).toContain(image(ID))
  })

  it.each<[string, (it: Machine) => Promise<unknown>]>([
    ["another image", (it) => it.set("image-id", "sha256:second\n")],
    [
      "another command",
      async (it) => {
        const file = join(it.dir, "schwartz/apps/worker/launcher.sh")
        await writeFile(file, `${await readFile(file, "utf8")}# corrected\n`)
      },
    ],
  ])("is replaced once after an installation by hand with %s", async (_what, change) => {
    const it = await installed()
    await it.worker("run")
    // The same again changes nothing.
    expect((await it.install()).code).toBe(0)
    await it.forget()
    await it.worker("run")
    expect(await guards(it)).toEqual([])

    await change(it)
    expect((await it.install()).code).toBe(0)
    await it.forget()
    // Whoever only asks does not end a worker that runs.
    await it.worker("doctor")
    expect(await guards(it)).toEqual([])
    const ran = await it.worker("run")
    expect(ran.out).toContain("from an earlier installation")
    // The old one goes first, and its worker with it; the new worker comes after the new rules.
    const kinds = (await it.calls()).map((c) => {
      if (c[0] === "exec") return c.includes("rules") ? "rules" : "probe"
      if (c.includes("--detach")) return "guard"
      return c[0] === "rm" && c.includes("schwartz-worker-guard") ? "removed" : c.at(-1)
    })
    const from = kinds.indexOf("removed")
    expect(kinds.slice(from).filter((k) => k !== "schwartz-worker")).toEqual(
      expect.arrayContaining(["removed", "guard", "rules", "probe", "run"]),
    )
    expect(kinds.indexOf("guard")).toBeGreaterThan(from)
    expect(kinds.lastIndexOf("run")).toBeGreaterThan(kinds.indexOf("probe", from))
    // And not once more.
    await it.forget()
    await it.worker("run")
    expect(await guards(it)).toEqual([])
  })

  it.each<[string, (it: Machine) => Promise<unknown>]>([
    ["says nothing of a label", (it) => it.set("label", "\n")],
    ["has a word of its own for a missing one", (it) => it.set("label", "<no value>\n")],
    ["cannot tell anything of a container", (it) => it.set("fail-inspect")],
    // As on a full disk.
    [
      "is fine, but the host can write nothing down",
      async (it) => {
        await rm(join(it.data, "update/guarded"), { force: true })
        await mkdir(join(it.data, "update/guarded.tmp"))
      },
    ],
  ])("is not ended at every start if the engine %s", async (_what, change) => {
    const it = await installed()
    await it.worker("run")
    await it.set("image-id", "sha256:second\n")
    expect((await it.install()).code).toBe(0)
    await change(it)
    await it.forget()
    for (let start = 0; start < 4; start++) await it.worker("run")
    const ended = (await it.calls()).filter(
      (c) => c[0] === "rm" && c.includes("--force") && c.includes("schwartz-worker-guard"),
    )
    expect(ended.length).toBeLessThanOrEqual(1)
    expect((await it.programs()).filter((c) => c.at(-1) === "run")).toHaveLength(4)
  })

  it("is replaced by joining too, but not by an update", async () => {
    const it = await installed()
    await it.worker("run")
    await it.forget()
    await it.offers(ID, { "a.txt": "a" })
    await approve(it, ID)
    expect((await it.worker("run")).out).toContain("Updated to commit")
    await it.worker("run")
    expect(await guards(it)).toEqual([])

    await it.set("image-id", "sha256:second\n")
    expect((await it.install()).code).toBe(0)
    await it.forget()
    expect((await it.worker("enroll", ...enroll)).code).toBe(0)
    expect(await guards(it)).toHaveLength(1)
  })

  it("starts no worker if the one that replaces it does not start", async () => {
    const it = await installed()
    await it.worker("run")
    await it.set("image-id", "sha256:second\n")
    await it.install()
    await it.set("fail-guard")
    await it.set("fail-rules")
    await it.forget()
    expect((await it.worker("run")).code).not.toBe(0)
    expect((await it.programs()).filter((c) => c.at(-1) === "run")).toEqual([])
  })

  it("is told this machine's own addresses, and tried by a user of its own", async () => {
    const it = await installed()
    // What the kernel says of a machine with a public address, read by the command's own line.
    const trie = `Main:
  +-- 0.0.0.0/0 3 0 5
     |-- 0.0.0.0
        /0 universe UNICAST
        |-- 93.184.216.34
           /32 host LOCAL
        |-- 93.184.216.255
           /32 link BROADCAST
     |-- 127.0.0.1
        /32 host LOCAL
Local:
        |-- 93.184.216.34
           /32 host LOCAL
`
    await it.set("fib_trie", trie)
    const script = await readFile(it.command, "utf8")
    expect(script.split("/proc/net/fib_trie").length).toBe(2)
    await writeFile(it.command, script.replace("/proc/net/fib_trie", join(it.fake, "fib_trie")))
    await it.worker("run")
    expect((await lastRules(it))?.at(-1)?.trim()).toBe("93.184.216.34 127.0.0.1")
    const probe = (await it.calls()).find((c) => c[0] === "exec" && c.includes("-e"))
    expect(after(probe, "--user")).toEqual(["1001:1001"])
    // A node on this very machine is reached once the machine enrolled there.
    await it.set("dns-node.example.org", "93.184.216.34 STREAM\n")
    expect((await it.worker("enroll", ...enroll)).code).toBe(0)
    expect(await it.state("network")).toBe("93.184.216.34")
  })

  it("is said to have ended when the worker comes back without it, and not at the first start", async () => {
    const it = await installed()
    expect((await it.worker("run")).out).not.toContain("filter")
    expect((await it.worker("run")).out).not.toContain("filter")
    await it.unset("guard")
    expect((await it.worker("run")).out).toContain("The network filter had ended")
  })

  it("has its rules set and tried before each start, and only once started", async () => {
    const it = await installed()
    await it.worker("run")
    await it.forget()
    await it.worker("run")
    expect(await guards(it)).toEqual([])
    const kinds = (await it.calls()).map((c) =>
      c[0] === "exec" ? (c.includes("rules") ? "rules" : "probe") : c.at(-1),
    )
    expect(kinds.slice(-3)).toEqual(["rules", "probe", "run"])
  })

  it.each(["guard", "rules", "probe"])(
    "starts no worker, and says so, if this fails: %s",
    async (what) => {
      const it = await installed()
      await it.set(`fail-${what}`)
      if (what === "guard") await it.set("fail-rules")
      const ran = await it.worker("run")
      expect(ran.code).not.toBe(0)
      expect(ran.out).toContain("the worker does not start")
      if (what === "guard") expect(ran.out).toContain("no guard for you")
      expect(await it.programs()).toEqual([])
    },
  )

  it("is not needed to put the data back", async () => {
    const it = await installed()
    await mkdir(join(it.data, "update"), { recursive: true })
    await writeFile(join(it.data, "update/trial"), `${ID}\n`)
    await it.set("fail-rules")
    expect((await it.worker("run")).out).toContain("was interrupted")
    const [restore, ...more] = await it.programs()
    expect(more).toEqual([])
    expect(restore?.slice(-2)).toEqual(["home", "restore"])
    expect(after(restore, "--network")).toEqual(["none"])
    expect(await it.state("trial")).toBe(null)
  })

  it("lets the node through at the private address where the machine enrolled", async () => {
    const it = await installed()
    await it.set("dns-node.example.org", "100.64.0.9 STREAM\n10.0.0.1 STREAM\n")
    const joined = await it.worker("enroll", ...enroll)
    expect(joined.code, joined.out).toBe(0)
    expect(await it.state("node")).toBe(`https://node.example.org:8443 ${key}`)
    expect(joined.out).toContain("The node is at 100.64.0.9")
    expect(await it.state("network")).toBe("100.64.0.9")
    // While it enrolled, nothing but that address, on a network apart from the running worker's.
    const rules = await lastRules(it)
    expect(rules?.slice(-4, -2)).toEqual(["only", "100.64.0.9"])
    expect(rules).toContain("schwartz-worker-joining")
    expect(after((await it.programs()).at(-1), "--network")).toEqual([
      "container:schwartz-worker-joining",
    ])
    await it.worker("run")
    const running = await lastRules(it)
    expect(running?.at(-4)).toBe("all")
    expect(running?.at(-3)?.trim()).toBe("100.64.0.9")
    expect(running).toContain("schwartz-worker-guard")
  })

  it("lets nothing through for a machine that did not enroll there", async () => {
    const it = await installed()
    await it.set("dns-node.example.org", "192.168.1.1 STREAM\n")
    await it.set("fail-enroll")
    expect((await it.worker("enroll", ...enroll)).code).toBe(1)
    expect(await it.state("network")).toBe(null)
    expect(await it.state("node")).toBe(NODE)
  })

  it.each(["93.184.216.34", "172.32.0.1", "100.128.0.1", "127.0.1.1"])(
    "makes no exception of %s",
    async (address) => {
      const it = await installed()
      await it.set("dns-node.example.org", `${address} STREAM\n`)
      expect((await it.worker("enroll", ...enroll)).code).toBe(0)
      expect(await it.state("network")).toBe(null)
      expect((await lastRules(it))?.at(-4)).toBe("all")
    },
  )

  describe("a node that moves (SPEC §4.3)", () => {
    const joinedAt = async (address: string) => {
      const it = await installed()
      await it.set("dns-node.example.org", `${address} STREAM\n`)
      expect((await it.worker("enroll", ...enroll)).code).toBe(0)
      await it.worker("network", "allow", "192.168.1.20")
      await it.forget()
      return it
    }

    it("is asked at its new address, which takes the place of the old one", async () => {
      const it = await joinedAt("100.64.0.9")
      await it.set("dns-new.example.org", "10.0.0.7 STREAM\n")
      const moved = await it.worker("node", "https://new.example.org/")
      expect(moved.code, moved.out).toBe(0)
      expect(await it.state("node")).toBe(`https://new.example.org ${key}`)
      expect(await it.state("network")).toBe("10.0.0.7\n192.168.1.20")
      const [asked, restart] = await it.programs()
      // By the program that was installed by hand, through a guard for this address alone.
      expect(asked?.slice(-2)).toEqual(["node", "https://new.example.org"])
      expect(after(asked, "--network")).toEqual(["container:schwartz-worker-joining"])
      expect(asked).toContain("schwartz-worker")
      expect((await lastRules(it))?.slice(-4, -2)).toEqual(["only", "10.0.0.7"])
      expect(restart?.at(-2)).toBe("restart")
      expect((await it.worker("node")).out).toContain("https://new.example.org")
    })

    it("no longer reaches the old address, wherever the old name leads by then", async () => {
      // The same name at another address, as after a move at home.
      const same = await joinedAt("100.64.0.9")
      await same.set("dns-node.example.org", "10.0.0.7 STREAM\n")
      expect((await same.worker("node", "https://node.example.org:8443")).code).toBe(0)
      expect(await same.state("network")).toBe("10.0.0.7\n192.168.1.20")
      // And again, once the old name is gone.
      await same.unset("dns-node.example.org")
      await same.set("dns-new.example.org", "10.0.0.8 STREAM\n")
      expect((await same.worker("node", "https://new.example.org")).code).toBe(0)
      expect(await same.state("network")).toBe("10.0.0.8\n192.168.1.20")

      // Whoever has the old name cannot take away what the operator allowed.
      const lured = await joinedAt("100.64.0.9")
      await lured.set("dns-node.example.org", "192.168.1.20 STREAM\n")
      await lured.set("dns-new.example.org", "10.0.0.7 STREAM\n")
      expect((await lured.worker("node", "https://new.example.org")).code).toBe(0)
      expect(await lured.state("network")).toBe("10.0.0.7\n192.168.1.20")

      // Nor does joining another node leave it open. What the operator allowed before stays theirs.
      await lured.set("dns-node.example.org", "192.168.1.20 STREAM\n")
      expect((await lured.worker("enroll", ...enroll)).code).toBe(0)
      expect(await lured.state("network")).toBe("192.168.1.20")
      await lured.set("dns-new.example.org", "10.0.0.7 STREAM\n")
      expect((await lured.worker("node", "https://new.example.org")).code).toBe(0)
      expect(await lured.state("network")).toBe("10.0.0.7\n192.168.1.20")
    })

    it("changes nothing if the node does not answer there", async () => {
      const it = await joinedAt("100.64.0.9")
      await it.set("dns-new.example.org", "10.0.0.7 STREAM\n")
      await it.set("fail-node")
      expect((await it.worker("node", "https://new.example.org")).code).toBe(1)
      for (const odd of ["https://x.example.org $(id)", "https://x.example.org;id"])
        expect((await it.worker("node", odd)).code).toBe(1)
      expect(await it.state("node")).toBe(`https://node.example.org:8443 ${key}`)
      expect(await it.state("network")).toBe("100.64.0.9\n192.168.1.20")
      expect((await it.programs()).filter((c) => c.includes("restart"))).toEqual([])
    })

    it("keeps an address that the old and the new name share, and needs none on the internet", async () => {
      const same = await joinedAt("100.64.0.9")
      await same.set("dns-new.example.org", "100.64.0.9 STREAM\n")
      expect((await same.worker("node", "https://new.example.org")).code).toBe(0)
      expect(await same.state("network")).toBe("100.64.0.9\n192.168.1.20")
      await same.set("dns-public.example.org", "93.184.216.34 STREAM\n")
      expect((await same.worker("node", "https://public.example.org")).code).toBe(0)
      expect(await same.state("network")).toBe("192.168.1.20")
    })
  })

  it("lets the node through under an update too, as the installed image enrolls", async () => {
    const it = await installed()
    await it.offers(ID, { "a.txt": "a" })
    await approve(it, ID)
    await it.worker("run")
    await it.set("dns-node.example.org", "100.64.0.9 STREAM\n")
    await it.forget()
    expect((await it.worker("enroll", ...enroll)).code).toBe(0)
    expect(await it.state("network")).toBe("100.64.0.9")
    const [enrolling] = await it.programs()
    expect(enrolling).toContain("schwartz-worker")
    expect(enrolling).not.toContain(image(ID))
  })

  it("takes other addresses from the operator, one at a time", async () => {
    const it = await installed()
    for (const bad of [
      "",
      "192.168.1",
      "192.168.1.0/24",
      "1.2.3.256",
      "nas.local",
      "1.2.3.4 5.6.7.8",
      "01.2.3.4",
      "1..2.3",
    ])
      expect((await it.worker("network", "allow", bad)).code, bad).toBe(1)
    expect(await it.state("network")).toBe(null)
    expect((await it.worker("network", "allow", "192.168.1.20")).code).toBe(0)
    expect((await it.worker("network", "allow", "10.1.2.3")).code).toBe(0)
    expect((await lastRules(it))?.at(-3)?.trim()).toBe("10.1.2.3 192.168.1.20")
    expect((await it.worker("network")).out).toContain("192.168.1.20")
    expect((await it.worker("network", "forbid", "10.1.2.3")).code).toBe(0)
    expect((await lastRules(it))?.at(-3)?.trim()).toBe("192.168.1.20")
    expect((await it.worker("network", "forbid", "192.168.1.20")).code).toBe(0)
    expect((await lastRules(it))?.at(-3)?.trim()).toBe("")
    expect((await it.worker("network")).out).toMatch(/only these addresses:\nnone$/m)
  })

  it("goes with the worker, and its network too", async () => {
    const it = await installed()
    const { code, out } = await it.worker("uninstall")
    expect(code, out).toBe(0)
    const calls = (await it.calls()).map((c) => c.join(" "))
    expect(calls.some((c) => /^rm --force .*schwartz-worker-guard/.test(c))).toBe(true)
    expect(calls).toContain("network rm schwartz-worker")
  })
})

describe("a Mac", () => {
  it("has no automatic mode, and takes one that was set for approve (SPEC §4.16)", async () => {
    const it = await installed()
    // Installing on a Mac downloads things, so this is the command for Linux without its engine.
    const script = await readFile(it.command, "utf8")
    const program = join(it.dir, "node")
    await writeFile(program, '#!/bin/sh\necho "mode $UPDATE_MODE"\n', { mode: 0o755 })
    await writeFile(
      it.command,
      script.replace("engine='docker'", "engine=''").replace("node=''", `node='${program}'`),
    )
    const refused = await it.worker("update", "mode", "automatic")
    expect(refused.code).toBe(1)
    expect(refused.out).toContain("A Mac has no automatic mode")
    expect(await it.state("mode")).toBe(null)

    await writeFile(join(it.data, "update/mode"), "automatic\n")
    const { out } = await it.worker("run")
    expect(out.split("A Mac has no automatic mode").length - 1).toBe(1)
    expect(out).toContain("mode approve")
  })
})
