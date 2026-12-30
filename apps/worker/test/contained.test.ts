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
 * makes that fail, `offer` and `bundle` are what the node has.
 */
const DOCKER = `#!/bin/sh
{ printf '%s\\037' "$@" | tr '\\n' ' '; echo; } >> "$FAKE/calls"
fails() { [ -e "$FAKE/fail-$1" ]; }
touch "$FAKE/images"
case "$1 $2" in
  'container inspect') [ ! -e "$FAKE/guard" ] || echo true ;;
  'image inspect') grep -qx "$3" "$FAKE/images" ;;
  'image rm') grep -vx "$3" "$FAKE/images" > "$FAKE/left"; mv "$FAKE/left" "$FAKE/images" ;;
  'image ls') cat "$FAKE/images" ;;
  'commit '*) echo "$3" >> "$FAKE/images" ;;
  'build '*) echo schwartz-worker:latest >> "$FAKE/images" ;;
  'exec '*) case "$*" in *' -e '*) ! fails probe ;; *) ! fails rules ;; esac ;;
  'run '*)
    case "$*" in
      *--detach*) if fails guard; then echo 'no guard for you' >&2; exit 1; fi; touch "$FAKE/guard" ;;
      *schwartz-worker-build*) cat > "$FAKE/built.tar"; ! fails build ;;
      *'main.ts offer') cat "$FAKE/offer" ;;
      *'main.ts bundle '*) cat "$FAKE/bundle" ;;
      *'main.ts run --trial') ! fails trial ;;
      *'main.ts enroll '*) ! fails enroll ;;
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
  await writeFile(join(root, "apps/worker/release.pub"), `${key}\n`)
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
  const start = (file: string, args: ReadonlyArray<string>, more: NodeJS.ProcessEnv = {}) => {
    const running = run(file, [...args], { cwd: dir, env: { ...env, ...more } })
    running.child.stdin?.end()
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
    start("/bin/sh", [join(root, "apps/worker/install.sh")], { SCHWARTZ_COMMIT: first, ...more })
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
    const next = await commit(files)
    await git("update-ref", "refs/heads/update", next)
    await git("bundle", "create", "--quiet", join(fake, "bundle"), "refs/heads/update")
    const at = `2026-06-02T00:00:0${minute++}.000Z`
    await writeFile(join(fake, "offer"), `waiting ${id} ${at} ${next} ${"b".repeat(64)} 10\n`)
    return next
  }
  const calls = async () =>
    (await readFile(join(fake, "calls"), "utf8").catch(() => ""))
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => l.split("\x1f").slice(0, -1))
  return {
    ...{ dir, data, command, fake, install, offers, calls, first },
    worker: (...args: Array<string>) => start(command, args),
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
type Machine = Awaited<ReturnType<typeof machine>>
const installed = async () => {
  const it = await machine()
  const done = await it.install()
  expect(done.code, done.out).toBe(0)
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
      [image(ID), `${own} home forget`],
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
    expect((await it.calls()).filter((c) => c.includes("schwartz-worker-build"))).toEqual([])
    expect((await it.programs()).at(-1)).toContain("run")
  })

  it("gives way to an installation by hand, which keeps every setting", async () => {
    const it = await installed()
    await it.offers(ID, { "a.txt": "a" })
    await approve(it, ID)
    await it.worker("run")
    await it.worker("update", "mode", "automatic")
    await it.worker("network", "allow", "192.168.1.20")
    const kept = ["key", "mode", "network", `${key}/newest`]
    const before = await Promise.all(kept.map(it.state))
    expect(before).not.toContain(null)
    await it.forget()
    const again = await it.install()
    expect(again.code, again.out).toBe(0)
    expect(await Promise.all(kept.map(it.state))).toEqual(before)
    expect(await it.state("version")).toBe(null)
    // Nor is the volume with its identity and models touched.
    expect((await it.calls()).filter((c) => c.includes("volume"))).toEqual([])
    await it.unset("offer")
    await it.set("offer", "current\n")
    await it.forget()
    await it.worker("run")
    expect((await it.programs()).at(-1)).toContain("schwartz-worker")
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
    expect(joined.out).toContain("The node is at 100.64.0.9")
    expect(await it.state("network")).toBe("100.64.0.9")
    // While it enrolled, nothing but that address, on a network apart from the running worker's.
    const rules = await lastRules(it)
    expect(rules?.slice(-3, -1)).toEqual(["only", "100.64.0.9"])
    expect(rules).toContain("schwartz-worker-joining")
    expect(after((await it.programs()).at(-1), "--network")).toEqual([
      "container:schwartz-worker-joining",
    ])
    await it.worker("run")
    const running = await lastRules(it)
    expect(running?.at(-3)).toBe("all")
    expect(running?.at(-2)?.trim()).toBe("100.64.0.9")
    expect(running).toContain("schwartz-worker-guard")
  })

  it("lets nothing through for a machine that did not enroll there", async () => {
    const it = await installed()
    await it.set("dns-node.example.org", "192.168.1.1 STREAM\n")
    await it.set("fail-enroll")
    expect((await it.worker("enroll", ...enroll)).code).toBe(1)
    expect(await it.state("network")).toBe(null)
  })

  it.each(["93.184.216.34", "172.32.0.1", "100.128.0.1", "127.0.1.1"])(
    "makes no exception of %s",
    async (address) => {
      const it = await installed()
      await it.set("dns-node.example.org", `${address} STREAM\n`)
      expect((await it.worker("enroll", ...enroll)).code).toBe(0)
      expect(await it.state("network")).toBe(null)
      expect((await lastRules(it))?.at(-3)).toBe("all")
    },
  )

  it("does not take the word of an update for where the node is", async () => {
    const it = await installed()
    await it.offers(ID, { "a.txt": "a" })
    await approve(it, ID)
    await it.worker("run")
    await it.set("dns-node.example.org", "192.168.1.1 STREAM\n")
    expect((await it.worker("enroll", ...enroll)).code).toBe(0)
    expect(await it.state("network")).toBe(null)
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
    expect((await lastRules(it))?.at(-2)?.trim()).toBe("10.1.2.3 192.168.1.20")
    expect((await it.worker("network")).out).toContain("192.168.1.20")
    expect((await it.worker("network", "forbid", "10.1.2.3")).code).toBe(0)
    expect((await lastRules(it))?.at(-2)?.trim()).toBe("192.168.1.20")
    expect((await it.worker("network", "forbid", "192.168.1.20")).code).toBe(0)
    expect((await lastRules(it))?.at(-2)?.trim()).toBe("")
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
