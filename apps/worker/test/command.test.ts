/**
 * install.sh and the parts of launcher.sh that a person meets while setting a machine up (SPEC §4.16,
 * §5.6), run for real with a home directory of their own. What would touch the machine (docker,
 * systemctl, launchctl, ...) is a stand-in that writes down how it was called.
 */
import { execFile, spawn } from "node:child_process"
import { existsSync } from "node:fs"
import {
  appendFile,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { generateKeyPair } from "@schwartz/contracts"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"

const run = promisify(execFile)
const WORKER = fileURLToPath(new URL("../", import.meta.url))
const key = generateKeyPair().publicKey

let scratch: string
beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "schwartz-command-"))
})
afterAll(() => rm(scratch, { recursive: true, force: true }))

/** Whatever a test leaves running, as when its time is up, ends before its stand-ins are deleted. */
const groups = new Set<number>()
afterEach(() => {
  for (const pid of groups) process.kill(-pid, "SIGTERM")
  groups.clear()
})

/** A checkout with this version's scripts, a home, and stand-ins for `uname` and what is given. */
const machine = async (system: "Linux" | "Darwin", programs: Readonly<Record<string, string>>) => {
  const dir = await mkdtemp(join(scratch, "machine-"))
  const [home, bin, root] = [join(dir, "home"), join(dir, "bin"), join(dir, "schwartz")]
  await mkdir(home)
  await mkdir(bin)
  await mkdir(join(root, "apps/worker/image"), { recursive: true })
  for (const file of ["install.sh", "launcher.sh", "Dockerfile", "host", "image/runtimes.txt"])
    await copyFile(join(WORKER, file), join(root, "apps/worker", file))
  const log = join(dir, "calls")
  await writeFile(log, "")
  const all: Record<string, string> = {
    // Never the real ones: they know the services of whoever runs this, not of this home directory.
    ...Object.fromEntries(["launchctl", "systemctl", "loginctl", "sudo"].map((n) => [n, "exit 1"])),
    uname: `case "$1" in -m) echo x86_64 ;; *) echo ${system} ;; esac`,
    ...programs,
  }
  // Whether Docker has the worker's data already.
  const volume = `case "$1 $2" in "volume inspect") [ -e "$HOME/volume" ]; exit ;; esac\n`
  for (const [name, does] of Object.entries(all)) {
    const body = name === "docker" ? volume + does : does
    await writeFile(
      join(bin, name),
      `#!/bin/sh\n${name === "uname" ? "" : `echo "${name} $*" >> '${log}'\n`}${body}\n`,
    )
    await chmod(join(bin, name), 0o755)
  }
  const command = join(home, ".local/bin/schwartz-worker")
  const sh = (
    script: string,
    input = "",
    env: NodeJS.ProcessEnv = {},
  ): Promise<{ code: number | null; out: string }> =>
    new Promise((resolve) => {
      const child = spawn("/bin/sh", ["-c", script], {
        cwd: dir,
        detached: true,
        env: {
          HOME: home,
          PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
          SHELL: "/bin/bash",
          XDG_RUNTIME_DIR: join(home, "run"),
          ...env,
        },
      })
      if (child.pid !== undefined) groups.add(child.pid)
      let out = ""
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (d: Buffer) => {
          out += d
        })
      child.on("close", (code) => {
        groups.delete(child.pid ?? 0)
        resolve({ code, out })
      })
      child.stdin.on("error", () => {}).end(input)
    })
  return {
    ...{ dir, home, bin, root, command, sh },
    install: (args = "", env: NodeJS.ProcessEnv = {}) =>
      sh(`sh '${root}/apps/worker/install.sh' ${args}`, "", env),
    worker: (args: string, input = "") => sh(`'${command}' ${args}`, input),
    pin: () => readFile(join(home, ".local/share/schwartz-worker/update/key"), "utf8"),
    calls: () => readFile(log, "utf8"),
  }
}

/** Docker that is there and does as it is told. A container takes all of its input, as a real one. */
const docker = { docker: "[ -t 0 ] || cat > /dev/null" }

describe("install.sh", () => {
  const keyed = `--release-key=${key}`

  it("pins the key of the owner's line once: not over another, and not as an update", async () => {
    const it = await machine("Linux", docker)
    const update = await it.install(keyed, {
      SCHWARTZ_COMMAND: join(it.dir, "new"),
      SCHWARTZ_UPDATE: "a",
    })
    // On Linux no update installs itself any more (SPEC §5.8).
    expect(update.code).toBe(1)
    expect(update.out).toContain("installed by hand")
    expect(await readdir(it.dir)).not.toContain("new")
    await expect(it.pin()).rejects.toThrow()

    const first = await it.install(keyed)
    expect(first.code, first.out).toBe(0)
    expect(first.out).not.toContain("twelve words")
    expect(await it.pin()).toBe(`${key}\n`)
    const other = generateKeyPair().publicKey
    const second = await it.install(`--release-key=${other}`)
    expect(await it.pin()).toBe(`${key}\n`)
    // Nobody knows yet which of the two is wrong, so it hands out no command, and no next step.
    expect(second.code).toBe(1)
    for (const both of [key, other]) expect(second.out).toContain(both)
    expect(second.out).toMatch(/by phone or message/)
    expect(second.out).not.toMatch(/update trust|Next:|To run this version/)
    // Without one, as after an update by hand, the pin stays and nothing is asked.
    const third = await it.install()
    expect(third.code, third.out).toBe(0)
    expect(third.out).not.toContain("twelve words")
    expect(await it.pin()).toBe(`${key}\n`)
  })

  it.each([
    ["ends before the key", "--release-key="],
    ["is cut in the option", "--release-k"],
    ["is cut in the key", keyed.slice(0, 60)],
    ["lacks the key's last letter", keyed.slice(0, -1)],
    ["has one letter more", `${keyed}A`],
    ["has a full stop after it", `${keyed}.`],
    ["is broken by a space", `${keyed.slice(0, 60)} ${keyed.slice(60)}`],
    ["has another kind of key", `--release-key=${"A".repeat(122)}`],
    ["has its hyphens made into a dash", keyed.replace("--", "\u2014")],
    ["names the key without the option", key],
    ["names two keys", `${keyed} ${keyed}`],
  ])("installs nothing with a line that %s", async (_how, args) => {
    const it = await machine("Linux", docker)
    const { code, out } = await it.install(args)
    expect(code).toBe(1)
    expect(out).toMatch(/line.*not complete|not complete.*line/)
    expect(await it.calls()).toBe("")
    expect(existsSync(it.command)).toBe(false)
    await expect(it.pin()).rejects.toThrow()
  })

  it("refuses a list of builds with a line that it does not know", async () => {
    const it = await machine("Linux", docker)
    await appendFile(join(it.root, "apps/worker/image/runtimes.txt"), "[exited with code 0]\n")
    const { code, out } = await it.install(keyed)
    expect(code).toBe(1)
    expect(out).toContain("[exited with code 0]")
    expect(await it.calls()).toBe("")
  })

  it("takes a build's name beside the key", async () => {
    const it = await machine("Linux", docker)
    for (const args of [`cpu-arm64 ${keyed}`, `${keyed} cpu-arm64`]) {
      const { code, out } = await it.install(args)
      expect(code, out).toBe(0)
      expect(out).toContain("(cpu-arm64)")
    }
    expect(await it.pin()).toBe(`${key}\n`)
  })

  it("installs without a key, pins none, and says so", async () => {
    const it = await machine("Linux", docker)
    const done = await it.install()
    expect(done.code, done.out).toBe(0)
    await expect(it.pin()).rejects.toThrow()
    // Not on the PATH yet: what it says to type next works all the same.
    expect(done.out).toContain(`${it.command} join`)
    expect(done.out).toContain("twelve words")
  })

  it.each([
    [
      "this user may not use Docker",
      { docker: "echo 'permission denied while trying to connect' >&2; exit 1", id: "echo me" },
      "sudo usermod -aG docker me",
    ],
    [
      "the new group does not count yet",
      { docker: "echo 'permission denied' >&2; exit 1", id: "echo docker" },
      "restart",
    ],
    [
      "Docker does not run",
      { docker: "echo 'Cannot connect to the Docker daemon' >&2; exit 1" },
      "sudo systemctl enable --now docker",
    ],
    [
      "containers get no GPU",
      {
        "nvidia-smi": "exit 0",
        docker: 'case "$*" in "run "*) echo "could not select device driver" >&2; exit 1 ;; esac',
      },
      "nvidia-container-toolkit",
    ],
  ])("says what to type when %s", async (_what, programs, advice) => {
    const it = await machine("Linux", programs as Record<string, string>)
    const { code, out } = await it.install(keyed)
    expect(code).toBe(1)
    expect(out).toContain(advice)
    // And how to go on, as the line that got here would stop at the directory it made.
    expect(out).toContain(`sh '${it.root}/apps/worker/install.sh' ${keyed}\n`)
    expect(existsSync(it.command)).toBe(false)
  })
})

// Where a real one would be found instead.
it.skipIf(existsSync("/usr/bin/docker") || existsSync("/usr/bin/podman"))(
  "says how to install Docker",
  async () => {
    const it = await machine("Linux", { "apt-get": "exit 0", id: "echo me" })
    const { code, out } = await it.install()
    expect(code).toBe(1)
    expect(out).toContain("sudo apt install docker.io && sudo usermod -aG docker me\n")
  },
)

describe("schwartz-worker join", () => {
  const COMMAND = `schwartz-worker enroll --coordinator=https://node.example.org --coordinator-key=${key} --token=${"A".repeat(22)}`
  const joining = async (pasted: string) => {
    const it = await machine("Linux", docker)
    await it.install()
    const done = await it.worker("join", pasted)
    const enrolled = (await it.calls()).split("\n").filter((c) => / enroll /.test(c))
    return { ...it, ...done, enrolled }
  }

  it("hands the pasted command over, then asks for a model", async () => {
    const { code, out, enrolled, calls } = await joining(`  ${COMMAND} \r\n`)
    expect(code, out).toBe(0)
    expect(enrolled).toHaveLength(1)
    expect(enrolled[0]).toMatch(new RegExp(`${COMMAND.slice("schwartz-worker ".length)}$`))
    expect(await calls()).toMatch(/enroll [\s\S]*model choose\n/)
    expect(out).toContain("schwartz-worker service install")
  })

  it.each([
    ["another program", "touch pwned"],
    ["another command of ours", "schwartz-worker update trust x"],
    ["a second command", `${COMMAND}; touch pwned`],
    ["a substitution", `${COMMAND}$(touch pwned)`],
    ["a redirection", `${COMMAND} > pwned`],
    ["a wildcard", `${COMMAND} *`],
    ["nothing", ""],
  ])("runs nothing of what was pasted: %s", async (_what, pasted) => {
    const { code, enrolled, dir } = await joining(`${pasted}\n`)
    expect(code).toBe(1)
    expect(enrolled).toEqual([])
    expect(await readdir(dir)).not.toContain("pwned")
  })

  // The person's own shell, in a terminal, with `join` started from it. What `join` leaves in the
  // terminal's input when it ends, however it ends, that shell would run.
  const HARMFUL = "touch pwned\n"
  /** The node, or a check, takes its time over `what`, and then ends like this. */
  const slow = (what: string, code: number) => ({
    docker: `[ -t 0 ] || cat > /dev/null; case "$*" in *"${what}"*) sleep 2; exit ${code} ;; esac`,
  })
  it.each<
    [
      what: string,
      pasted: string,
      late?: string,
      programs?: Record<string, string>,
      during?: string,
    ]
  >([
    ["a second line", `${COMMAND}\n${HARMFUL}`],
    ["Ctrl-C", `\x03\n${HARMFUL}`],
    ["Ctrl-C twice", `\x03\x03\n${HARMFUL}`],
    ["Ctrl-D", `\x04${HARMFUL}`],
    ["Ctrl-Z", `\x1a\n${HARMFUL}`],
    ["Ctrl-\\", `\x1c\n${HARMFUL}`],
    ["the command, then Ctrl-C", `${COMMAND}\n\x03\n${HARMFUL}`],
    ["a line that comes late", `\x03\n`, HARMFUL],
    ["a second line, and the node refuses", `${COMMAND}\n${HARMFUL}`, "", slow(" enroll ", 1)],
    ["a paste during a check that fails", HARMFUL, "", slow("--joining", 1), "--joining"],
    ["Ctrl-C during the check", `\x03\n${HARMFUL}`, "", slow("--joining", 0), "--joining"],
    ["Ctrl-C while the page is awaited", `${COMMAND}\n`, `\x03\n${HARMFUL}`, slow(" enroll ", 0)],
  ])("leaves nothing of a paste for the shell: %s", async (...row) => {
    const [, pasted, late = "", programs = docker, during] = row
    const it = await machine("Linux", programs)
    await it.install()
    const shell = "/bin/bash --norc --noprofile -i"
    // `cat`: on a Mac `script` takes no socket, which is what Node.js would give it.
    const terminal =
      process.platform === "darwin"
        ? `script -q /dev/null ${shell}`
        : `script -qec '${shell}' /dev/null`
    const child = spawn("/bin/sh", ["-c", `cat | ${terminal}`], {
      cwd: it.dir,
      env: { HOME: it.home, PATH: `${it.bin}:/usr/bin:/bin:/usr/sbin:/sbin` },
      detached: true,
    })
    let out = ""
    child.stdout.on("data", (d: Buffer) => {
      out += d
    })
    const shows = async (text: () => boolean | Promise<boolean>) =>
      expect.poll(text, { timeout: 20_000, interval: 50, message: out }).toBe(true)
    try {
      await shows(() => /bash-[\d.]+[$#] $/.test(out))
      child.stdin.write(`'${it.command}' join; echo it-"ended"\n`)
      await shows(async () =>
        during === undefined ? out.includes("\r\n> ") : (await it.calls()).includes(during),
      )
      child.stdin.write(pasted)
      // Longer than the pauses that a terminal's paste has by itself.
      if (late !== "") await new Promise((r) => setTimeout(r, 500))
      if (programs !== docker && late !== "")
        await shows(async () => (await it.calls()).includes(" enroll "))
      child.stdin.write(late)
      await shows(() => out.includes("it-ended") || existsSync(join(it.dir, "pwned")))
      // The shell reads on now, and runs what is left. This comes after it.
      child.stdin.write('echo shell-"done"\n')
      await shows(() => out.includes("shell-done"))
      expect(await readdir(it.dir)).not.toContain("pwned")
    } finally {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGHUP")
    }
  })

  it("refuses a command that names another key than the owner's line", async () => {
    const it = await machine("Linux", docker)
    await it.install(`--release-key=${key}`)
    const other = `${COMMAND} --release-key=${generateKeyPair().publicKey}`
    for (const { code, out } of [
      await it.worker("join", `${other}\n`),
      await it.worker(other.slice(16)),
    ]) {
      expect(code).toBe(1)
      expect(out).toContain("another release key")
    }
    expect(await it.calls()).not.toContain(" enroll ")
    expect((await it.worker("join", `${COMMAND} --release-key=${key}\n`)).code).toBe(0)
  })
})

describe("schwartz-worker service", () => {
  // The unit that the user's one service manager knows by the name, whichever home directory asks.
  const FRAGMENT = `case "$*" in *" show "*)
      own="$HOME/.config/systemd/user/schwartz-worker.service"
      if [ -e "$HOME/fragment" ]; then cat "$HOME/fragment"
      elif [ -e "$own" ]; then echo "FragmentPath=$own"
      else echo "FragmentPath="; fi
      exit ;; esac
`
  const systemd = {
    ...docker,
    // It runs what a unit of the runtime directory says, as systemd would, and knows no other start.
    systemctl: `${FRAGMENT}case "$*" in *" start schwartz-worker-check"*)
      sed -n 's/^ExecStart=//p' "$XDG_RUNTIME_DIR/systemd/user/schwartz-worker-check.service" |
        sed "s#%t#$XDG_RUNTIME_DIR#g" > "$HOME/check"
      AS_SERVICE=1 sh "$HOME/check" ;; esac`,
    // Without the bus of the user, as where dbus-user-session is not installed.
    "systemd-run": 'echo "Failed to connect to bus: No such file or directory" >&2; exit 1',
    // Nobody whose services this machine really starts, as it does on GitHub: launcher.sh looks there too.
    id: `case "$1" in -un) echo schwartz-test ;; *) exec /usr/bin/id "$@" ;; esac`,
    loginctl: `case "$1" in enable-linger) touch "$HOME/lingers" ;; *) [ ! -e "$HOME/lingers" ] || echo Linger=yes ;; esac`,
  }
  const unitOf = (home: string) => join(home, ".config/systemd/user/schwartz-worker.service")

  it("sets up systemd, says how it is, and removes itself", async () => {
    const it = await machine("Linux", systemd)
    await it.install()
    expect((await it.worker("service status")).code).toBe(1)
    const installed = await it.worker("service install")
    expect(installed.code, installed.out).toBe(0)
    expect(installed.out).not.toContain("could not be checked")
    expect(await readFile(unitOf(it.home), "utf8")).toContain(
      "ExecStart=%h/.local/bin/schwartz-worker run\n",
    )
    // The worker ends with this to be started again, which is no failure.
    expect(await readFile(unitOf(it.home), "utf8")).toMatch(
      /\nRestart=always\n[\s\S]*\nSuccessExitStatus=75\n/,
    )
    expect(await it.calls()).toMatch(/systemctl --user enable [\s\S]*loginctl enable-linger/)
    expect(await it.worker("service status")).toMatchObject({
      code: 0,
      out: expect.stringContaining("journalctl --user -u schwartz-worker"),
    })
    // A file that someone changed is kept beside the new one.
    await writeFile(unitOf(it.home), "[Service]\nNice=5\n")
    expect((await it.worker("service install")).out).toContain("service.old")
    expect(await readFile(`${unitOf(it.home)}.old`, "utf8")).toContain("Nice=5")
    const removed = await it.worker("service remove")
    expect(removed.code, removed.out).toBe(0)
    expect(existsSync(unitOf(it.home))).toBe(false)
    expect(await it.calls()).toContain("systemctl --user disable")
  })

  const asService = (does: string) => ({
    ...systemd,
    docker: `if [ -n "\${AS_SERVICE:-}" ]; then ${does}; fi; ${docker.docker}`,
  })

  it.each([
    [
      "Docker answers a service with something else",
      asService("echo 'no such host' >&2; exit 1"),
      "no such host",
    ],
    [
      "systemd does not start the check",
      {
        ...systemd,
        systemctl: `${FRAGMENT}case "$*" in *" start schwartz-worker-check"*) echo "odd systemd" >&2; exit 1 ;; esac`,
      },
      "odd systemd",
    ],
  ])("goes on, and says so, if it cannot be checked: %s", async (_what, programs, why) => {
    const it = await machine("Linux", programs)
    await it.install()
    const { code, out } = await it.worker("service install")
    expect(code, out).toBe(0)
    expect(out).toContain(why)
    expect(out).not.toMatch(/may not use/)
    expect(existsSync(unitOf(it.home))).toBe(true)
    // The check leaves nothing.
    expect(await readdir(join(it.home, "run"), { recursive: true })).toEqual([
      "systemd",
      "systemd/user",
    ])
  })

  it("installs nothing if services of this user may not use Docker, or there is no systemd", async () => {
    const denied = await machine(
      "Linux",
      asService("echo 'permission denied while trying to connect' >&2; exit 1"),
    )
    await denied.install()
    const { code, out } = await denied.worker("service install")
    expect(code).toBe(1)
    expect(out).toMatch(/restart/i)
    expect(existsSync(unitOf(denied.home))).toBe(false)

    const without = await machine("Linux", { ...systemd, systemctl: "exit 1" })
    await without.install()
    expect(await without.worker("service install")).toMatchObject({
      code: 1,
      out: expect.stringContaining("systemd=true"),
    })
  })

  it.skipIf(process.platform !== "darwin")("sets up launchd on a Mac", async () => {
    // Installing on a Mac downloads things, so the command is the one for Linux, moved to a Mac.
    const it = await machine("Linux", {
      ...docker,
      launchctl: `case "$1" in print) [ -e "$HOME/loaded" ] && printf '\\tpath = %s\\n\\tstate = running\\n' "$HOME/Library/LaunchAgents/schwartz-worker.plist" ;; bootstrap) touch "$HOME/loaded" ;; bootout) rm "$HOME/loaded" ;; esac`,
    })
    await it.install()
    await writeFile(join(it.bin, "uname"), "#!/bin/sh\necho Darwin\n")
    const plist = join(it.home, "Library/LaunchAgents/schwartz-worker.plist")
    for (let twice = 0; twice < 2; twice++) {
      const installed = await it.worker("service install")
      expect(installed.code, installed.out).toBe(0)
    }
    const { stdout } = await run("plutil", ["-convert", "json", "-o", "-", plist])
    expect(JSON.parse(stdout)).toMatchObject({
      Label: "schwartz-worker",
      ProgramArguments: ["/usr/bin/caffeinate", "-i", it.command, "run"],
      RunAtLoad: true,
      KeepAlive: true,
    })
    expect((await it.worker("service status")).code).toBe(0)
    expect((await it.worker("service remove")).code).toBe(0)
    expect(existsSync(plist)).toBe(false)
    expect((await it.worker("service status")).code).toBe(1)
  })
})

describe("a service of the same name that belongs to another installation of this user", () => {
  // As the user's one service manager answers, whatever HOME is.
  const managers = {
    Linux: {
      says: (path: string) => `FragmentPath=${path}\n`,
      programs: {
        ...docker,
        systemctl: `case "$*" in *" show "*) cat "$HOME/other" ;; esac`,
      },
      own: ".config/systemd/user/schwartz-worker.service",
      touches: /systemctl --user .*(disable|stop|restart|enable|start) .*schwartz-worker( |$)/m,
    },
    Darwin: {
      says: (path: string) =>
        `gui/501/schwartz-worker = {\n\tactive count = 1\n\tpath = ${path}\n\tstate = running\n}\n`,
      programs: { ...docker, launchctl: `case "$1" in print) cat "$HOME/other" ;; esac` },
      own: "Library/LaunchAgents/schwartz-worker.plist",
      touches: /launchctl (bootout|bootstrap|kill|kickstart|unload|remove)/,
    },
  }
  const beside = async (system: "Linux" | "Darwin", other: string) => {
    const manager = managers[system]
    // Installing on a Mac downloads things, so the command is the one for Linux, moved to a Mac.
    const it = await machine("Linux", manager.programs)
    await it.install()
    await writeFile(join(it.bin, "uname"), `#!/bin/sh\necho ${system}\n`)
    await writeFile(join(it.home, "other"), other)
    // A file of our own, too: it does not make the service ours.
    await mkdir(join(it.home, manager.own, ".."), { recursive: true })
    await writeFile(join(it.home, manager.own), "")
    return { ...it, touched: async () => manager.touches.test(await it.calls()) }
  }
  const elsewhere = (system: "Linux" | "Darwin") => join("/elsewhere", managers[system].own)
  const both = ["Linux", "Darwin"] as const

  it.each(both)("is left alone by `service remove` and `uninstall` on %s", async (system) => {
    const it = await beside(system, managers[system].says(elsewhere(system)))
    const removed = await it.worker("service remove")
    expect(removed.out).toContain(elsewhere(system))
    expect(await it.touched()).toBe(false)
    const { code, out } = await it.worker("uninstall", "\n")
    expect(code, out).toBe(0)
    expect(out).toContain(elsewhere(system))
    expect(await it.touched()).toBe(false)
    expect(existsSync(it.command)).toBe(false)
  })

  it.each(both)("stops `service install`, which says what to do, on %s", async (system) => {
    const it = await beside(system, managers[system].says(elsewhere(system)))
    const { code, out } = await it.worker("service install")
    expect(code).toBe(1)
    expect(out).toContain(elsewhere(system))
    expect(out).toContain("service remove")
    expect(await it.touched()).toBe(false)
    // Nor does its running count as ours.
    const status = await it.worker("service status")
    expect(status.code).toBe(1)
    expect(status.out).toContain(elsewhere(system))
    expect(status.out).not.toContain("The worker runs")
  })

  it.each(both)("is left alone if nobody can tell whose it is, on %s", async (system) => {
    const it = await beside(system, "something else entirely\n")
    expect((await it.worker("service install")).code).toBe(1)
    const { out } = await it.worker("service remove")
    expect(out).toContain("whose")
    expect((await it.worker("uninstall", "\n")).code).toBe(0)
    expect(await it.touched()).toBe(false)
  })

  it.each(both)("is told from our own, also through a link, on %s", async (system) => {
    const it = await beside(system, "")
    const link = join(it.dir, "link")
    await symlink(it.home, link)
    await writeFile(join(it.home, "other"), managers[system].says(join(link, managers[system].own)))
    // On a Mac it waits until launchd knows the service no more.
    if (system === "Darwin")
      await writeFile(
        join(it.bin, "launchctl"),
        `#!/bin/sh\necho "launchctl $*" >> '${it.dir}/calls'\ncase "$1" in print) cat "$HOME/other" 2> /dev/null ;; bootout) rm "$HOME/other" ;; esac\n`,
      )
    const removed = await it.worker("service remove")
    expect(removed.code, removed.out).toBe(0)
    expect(await it.calls()).toMatch(system === "Linux" ? /disable/ : /bootout/)
  })
})

describe("install.sh beside another installation that uses the same Docker", () => {
  it("stops before it replaces anything, as the other's data would be at stake", async () => {
    const it = await machine("Linux", docker)
    await writeFile(join(it.home, "volume"), "")
    for (let twice = 0; twice < 2; twice++) {
      const { code, out } = await it.install(`--release-key=${key}`)
      expect(code).toBe(1)
      expect(out).toContain("another home directory")
    }
    expect(await it.calls()).not.toMatch(/docker build/)
    expect(existsSync(it.command)).toBe(false)
  })

  it("takes a home directory that knows the data for the same one", async () => {
    const it = await machine("Linux", docker)
    await writeFile(join(it.home, "volume"), "")
    await mkdir(join(it.home, ".local/share/schwartz-worker/update"), { recursive: true })
    const { code, out } = await it.install(`--release-key=${key}`)
    expect(code, out).toBe(0)
  })
})

describe("schwartz-worker uninstall", () => {
  const images = {
    docker: `case "$*" in "images "*) [ -e "$HOME/gone" ] || echo schwartz-worker:latest; echo mine:latest; echo my/schwartz-worker:1 ;; "ps -q "*) cat "$HOME/running" 2> /dev/null || true ;; "image rm "*) touch "$HOME/gone" ;; esac`,
    systemctl: `case "$*" in *" show "*) echo "FragmentPath=$HOME/.config/systemd/user/schwartz-worker.service" ;; esac`,
    loginctl: "echo yes",
  }
  const installed = async () => {
    const it = await machine("Linux", images)
    await it.install(`--release-key=${key}`)
    await it.worker("service install")
    await writeFile(join(it.home, "volume"), "")
    const data = join(it.home, ".local/share/schwartz-worker")
    await mkdir(join(data, "versions/abc/src"), { recursive: true })
    return { ...it, data }
  }

  it("keeps the machine's identity and models unless told otherwise", async () => {
    const it = await installed()
    const { code, out } = await it.worker("uninstall", "\n")
    expect(code, out).toBe(0)
    expect(existsSync(it.command)).toBe(false)
    expect(existsSync(join(it.home, ".config/systemd/user/schwartz-worker.service"))).toBe(false)
    // The pin goes with the identity: the machine that comes back trusts whom it trusted.
    expect(await readdir(it.data)).toEqual(["update"])
    // By our own names: an operator may have named the same image, or one built on it.
    const removed = (await it.calls()).split("\n").filter((c) => c.startsWith("docker image rm"))
    expect(removed).toContain("docker image rm schwartz-worker:latest")
    expect(removed.join("\n")).not.toMatch(/mine|my\/|node| -f|--force/)
    expect(await it.calls()).not.toContain("volume rm")
    // It did not make the checkout, and does not delete it.
    expect(existsSync(it.root)).toBe(true)
    expect(out).toContain(it.root)
  })

  it("deletes all of it on a yes", async () => {
    const it = await installed()
    const { code, out } = await it.worker("uninstall", "yes\n")
    expect(code, out).toBe(0)
    expect(await it.calls()).toContain("docker volume rm schwartz-worker")
    expect(existsSync(it.data)).toBe(false)
  })

  it("deletes nothing while a worker runs", async () => {
    const it = await installed()
    await writeFile(join(it.home, "running"), "feedbeef\n")
    expect((await it.worker("uninstall", "yes\n")).code).toBe(1)
    expect(existsSync(it.command)).toBe(true)
    expect(await it.calls()).not.toMatch(/volume rm|image rm/)
  })

  it.skipIf(process.platform !== "darwin")("asks the lock on the data on a Mac", async () => {
    const it = await installed()
    await writeFile(join(it.bin, "uname"), "#!/bin/sh\necho Darwin\n")
    await writeFile(join(it.bin, "launchctl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    const script = await readFile(it.command, "utf8")
    await writeFile(it.command, script.replace("engine='docker'", "engine=''"))
    await mkdir(join(it.data, "home"))
    const worker = new DatabaseSync(join(it.data, "home/lock"))
    worker.exec("BEGIN EXCLUSIVE")
    const refused = await it.worker("uninstall", "yes\n")
    expect(refused.code, refused.out).toBe(1)
    expect(refused.out).toContain("still runs")
    expect(existsSync(it.command)).toBe(true)
    worker.close()
    const done = await it.worker("uninstall", "yes\n")
    expect(done.code, done.out).toBe(0)
    expect(existsSync(it.data)).toBe(false)
  })
})
