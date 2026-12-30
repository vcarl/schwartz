/**
 * install.sh and the parts of launcher.sh that a person meets while setting a machine up (SPEC §4.16,
 * §5.6), run for real with a home directory of their own. What would touch the machine (docker,
 * systemctl, launchctl, ...) is a stand-in that writes down how it was called.
 */
import { execFile, spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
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
  scratch = await mkdtemp(join(tmpdir(), "schwartz-command-"))
})
afterAll(() => rm(scratch, { recursive: true, force: true }))

/** A checkout with this version's scripts, a home, and stand-ins for `uname` and what is given. */
const machine = async (system: "Linux" | "Darwin", programs: Readonly<Record<string, string>>) => {
  const dir = await mkdtemp(join(scratch, "machine-"))
  const [home, bin, root] = [join(dir, "home"), join(dir, "bin"), join(dir, "schwartz")]
  await mkdir(home)
  await mkdir(bin)
  await mkdir(join(root, "apps/worker/image"), { recursive: true })
  for (const file of ["install.sh", "launcher.sh", "Dockerfile", "image/runtimes.txt"])
    await copyFile(join(WORKER, file), join(root, "apps/worker", file))
  const log = join(dir, "calls")
  await writeFile(log, "")
  const all: Record<string, string> = {
    uname: `case "$1" in -m) echo x86_64 ;; *) echo ${system} ;; esac`,
    ...programs,
  }
  for (const [name, body] of Object.entries(all)) {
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
        env: {
          HOME: home,
          PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
          SHELL: "/bin/bash",
          ...env,
        },
      })
      let out = ""
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (d: Buffer) => {
          out += d
        })
      child.on("close", (code) => resolve({ code, out }))
      child.stdin.on("error", () => {}).end(input)
    })
  return {
    ...{ dir, home, bin, root, command, sh },
    install: (env: NodeJS.ProcessEnv = {}) => sh(`sh '${root}/apps/worker/install.sh'`, "", env),
    worker: (args: string, input = "") => sh(`'${command}' ${args}`, input),
    pin: () => readFile(join(home, ".local/share/schwartz-worker/update/key"), "utf8"),
    calls: () => readFile(log, "utf8"),
  }
}

/** Docker that is there and does as it is told. A container takes all of its input, as a real one. */
const docker = { docker: "[ -t 0 ] || cat > /dev/null" }

describe("install.sh", () => {
  it("pins the key in the code once: not over another, and not as an update", async () => {
    const it = await machine("Linux", docker)
    const file = join(it.root, "apps/worker/release.pub")
    await writeFile(file, `${key}\n`)
    const update = await it.install({ SCHWARTZ_COMMAND: join(it.dir, "new"), SCHWARTZ_UPDATE: "a" })
    expect(update.code, update.out).toBe(0)
    await expect(it.pin()).rejects.toThrow()

    const first = await it.install()
    expect(first.code, first.out).toBe(0)
    expect(await it.pin()).toBe(`${key}\n`)
    const other = generateKeyPair().publicKey
    await writeFile(file, `${other}\n`)
    const second = await it.install()
    expect(await it.pin()).toBe(`${key}\n`)
    expect(second.out).toContain(`schwartz-worker update trust ${other}`)

    await writeFile(file, "not a key\n")
    expect((await it.install()).code).toBe(1)
  })

  it("installs without a key in the code, and pins none", async () => {
    const it = await machine("Linux", docker)
    const done = await it.install()
    expect(done.code, done.out).toBe(0)
    await expect(it.pin()).rejects.toThrow()
    // Not on the PATH yet: what it says to type next works all the same.
    expect(done.out).toContain(`${it.command} join`)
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
    const { code, out } = await it.install()
    expect(code).toBe(1)
    expect(out).toContain(advice)
    // And how to go on, as the line that got here would stop at the directory it made.
    expect(out).toContain(`sh '${it.root}/apps/worker/install.sh'`)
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

  it("does not leave a second line for the shell", async () => {
    const it = await machine("Linux", docker)
    await it.install()
    // `script` gives it a terminal, as the person has one. Its arguments differ between systems.
    const terminal =
      process.platform === "darwin" ? "script -q /dev/null sh go" : "script -qec 'sh go' /dev/null"
    // What reads the terminal after `join`, as the person's shell would.
    await writeFile(
      join(it.dir, "go"),
      `'${it.command}' join\nstty -icanon min 0 time 5\nprintf 'left:%s:\\n' "$(cat)"\n`,
    )
    const { out } = await it.sh(
      `(sleep 1; printf '%s\\ntouch pwned\\n' '${COMMAND}'; sleep 3) | ${terminal}`,
    )
    expect(out).toContain("left::")
    expect(await it.calls()).toContain(" enroll ")
  }, 20_000)

  it("refuses a command that names another key than the code", async () => {
    const it = await machine("Linux", docker)
    await writeFile(join(it.root, "apps/worker/release.pub"), `${key}\n`)
    await it.install()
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
  const systemd = {
    ...docker,
    systemctl: "exit 0",
    "systemd-run": 'shift 4; "$@"',
    loginctl: `case "$1" in enable-linger) touch "$HOME/lingers" ;; *) [ ! -e "$HOME/lingers" ] || echo Linger=yes ;; esac`,
  }
  const unitOf = (home: string) => join(home, ".config/systemd/user/schwartz-worker.service")

  it("sets up systemd, says how it is, and removes itself", async () => {
    const it = await machine("Linux", systemd)
    await it.install()
    expect((await it.worker("service status")).code).toBe(1)
    const installed = await it.worker("service install")
    expect(installed.code, installed.out).toBe(0)
    expect(await readFile(unitOf(it.home), "utf8")).toContain(
      "ExecStart=%h/.local/bin/schwartz-worker run\n",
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

  it("installs nothing if services of this user may not use Docker, or there is no systemd", async () => {
    const denied = await machine("Linux", { ...systemd, "systemd-run": "exit 1" })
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
      launchctl: `case "$1" in print) [ -e "$HOME/loaded" ] && echo "state = running" ;; bootstrap) touch "$HOME/loaded" ;; bootout) rm "$HOME/loaded" ;; esac`,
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

describe("schwartz-worker uninstall", () => {
  const images = {
    docker: `case "$*" in "images "*) [ -e "$HOME/gone" ] || echo schwartz-worker:latest; echo mine:latest; echo my/schwartz-worker:1 ;; "ps -q "*) cat "$HOME/running" 2> /dev/null || true ;; "image rm "*) touch "$HOME/gone" ;; esac`,
    systemctl: "exit 0",
    "systemd-run": "exit 0",
    loginctl: "echo yes",
  }
  const installed = async () => {
    const it = await machine("Linux", images)
    await writeFile(join(it.root, "apps/worker/release.pub"), `${key}\n`)
    await it.install()
    await it.worker("service install")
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
    expect(removed.join("\n")).not.toMatch(/mine|my\/| -f|--force/)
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
})
