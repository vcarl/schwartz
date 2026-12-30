/**
 * The owner's side of worker updates (SPEC §4.16, §5.9). Runs where the release key is, which is not
 * the node. See `USAGE`.
 */
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  createReadStream,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { pipeline } from "node:stream/promises"
import {
  exportPrivateKey,
  generateKeyPair,
  importPrivateKey,
  keyIdOf,
  RELEASE_REF,
  releaseKeyWordsOf,
  signObject,
  UPDATE_PATH,
  UPDATE_REF,
  updateIdOf,
} from "@schwartz/contracts"

const USAGE = `usage: node tools/update/src/main.ts <command>
  keygen <file>                              make a release key, in a file outside any clone. Keep it
                                             off the node, and back it up
  release <node> --key <file> [<commit>]     sign a commit (default: HEAD) of the repository in the
                                             current directory, and push it to the node's repository
                                             as what its workers should run. <node> is a git remote
                                             or an address; with \`--key -\` the key comes from stdin
  line <node> [<commit>]                     print the line that installs a worker again, for a commit
                                             (default: HEAD) that is released`

/**
 * Stopped by the person at the keyboard: ends the git that runs, so that what follows cleans up. Its
 * helpers have to end too: on Linux they outlive it, and hold its output open until the node answers.
 * So git leads a process group of its own, but where it asks for a password, as that takes away the
 * terminal.
 */
const alone = (args: ReadonlyArray<string>) => args[0] !== "credential"
let endGit = () => {}
let stopped = false
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => {
    stopped = true
    endGit()
  })

const git = (
  args: ReadonlyArray<string>,
  { cwd = process.cwd(), input = "", env = process.env } = {},
): Promise<string> =>
  new Promise((done, failed) => {
    if (stopped) throw new Error("Interrupted.")
    const child = spawn("git", args, { cwd, env, detached: alone(args) })
    endGit = () => {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
      if (alone(args)) return void process.kill(-child.pid, "SIGTERM")
      child.kill()
      child.stdout.destroy()
      child.stderr.destroy()
    }
    let [out, stderr] = ["", ""]
    child.stdout.setEncoding("utf8").on("data", (text) => {
      out += text
    })
    child.stderr.setEncoding("utf8").on("data", (text) => {
      stderr += text
    })
    child.on("error", failed)
    child.on("close", (code) => {
      if (stopped) failed(new Error("Interrupted."))
      else if (code === 0) done(out.trim())
      else failed(Object.assign(new Error(`git ${args[0]} failed (${code})`), { stderr }))
    })
    // It may end without reading it.
    child.stdin.on("error", () => {}).end(input)
  })

/** Whoever installs a worker by hand pins the key that is here (SPEC §4.16). */
const KEY_FILE = "apps/worker/release.pub"
const putKey = (publicKey: string) =>
  `  echo ${publicKey} > ${KEY_FILE}\n  git add ${KEY_FILE}\n  git commit -m "chore: our release key" ${KEY_FILE}\n`

/** The address of a node's repository, which may be given as a git remote. */
const addressOf = async (remote: string) => {
  const url = await git(["ls-remote", "--get-url", "--", remote])
  if (!/^https?:\/\//.test(url)) throw new Error(`${remote} is not the address of a node: ${url}`)
  return url
}

const offeredBy = async (url: string) =>
  (
    await globalThis.fetch(new URL(UPDATE_PATH, new URL(url).origin), {
      signal: AbortSignal.timeout(60_000),
    })
  ).text()

/**
 * What installs a worker from a node that may have been taken over (SPEC §4.16). `-n`: git checks
 * nothing out before the id is known. A node can make `clone` create a branch that is named like the
 * id: `git checkout <id>` would prefer it, hence `reset`. In a repository with the other hash the id is
 * no id, and any command would take the branch, hence `rev-parse`, which prints the commit behind it. For
 * a name it does not know it prints that and fails, unseen, but then `reset` fails too. `./`: a person's
 * CDPATH could lead `cd` to another clone.
 */
const installLine = (address: string, commit: string): string => {
  const url = new URL(address)
  url.username = ""
  url.password = ""
  const plain = /^[\w.:/~%-]+$/.test(url.href) ? url.href : `'${url.href.replaceAll("'", "%27")}'`
  return `git clone -n ${plain} schwartz && cd ./schwartz && test $(git rev-parse ${commit}) = ${commit} && git reset -q --hard ${commit} && sh apps/worker/install.sh`
}

const showLine = (address: string, commit: string) => {
  const line = installLine(address, commit)
  const here = /^(localhost|127\..*|\[::1\])$/.test(new URL(address).hostname)
  process.stderr.write(
    `\nTo let someone install a worker, send them this line by phone or message. Never through the node or its console: whoever takes over the node could put another in its place. The guide, for them to read on, is docs/JOIN.md in the folder that it makes.\n\n${line}\n\n${
      here
        ? `Its address reaches the node only from this computer. For others, put the node's own there: line https://<node>/schwartz.git ${commit}\n\n`
        : ""
    }`,
  )
  return line
}

/** What a Linux worker keeps from its installation by hand, whatever is released (SPEC §5.8). */
const BY_HAND = ["Dockerfile", "launcher.sh", "install.sh", "image/pnpm", "image/fetch-runtime.mjs"]
const HOST_FILE = "apps/worker/host"
/** The number of the command that a commit needs, or null. */
const hostOf = async (commit: string, cwd = process.cwd()) => {
  const text = await git(["cat-file", "blob", `${commit}:${HOST_FILE}`], { cwd }).catch(() => "")
  return /^\d{1,6}$/.test(text) ? Number(text) : null
}

/** Tells the owner what this release does not bring to Linux workers, compared with the last one. */
const sayWhatStays = async (bare: string, commit: string, offered: string) => {
  // Only the node's word, and only for this message.
  const before = /"commit":"([0-9a-f]{40,64})"/.exec(offered)?.[1]
  if (before === undefined) return
  const paths = BY_HAND.map((f) => `apps/worker/${f}`)
  const changed = await git(["diff", "--name-only", before, commit, "--", ...paths], {
    cwd: bare,
  }).catch(() => "")
  const [was, is] = [await hostOf(before, bare), await hostOf(commit, bare)]
  if (is !== null && is > (was ?? 0))
    process.stderr.write(
      `Linux workers do not install this release as an update: ${HOST_FILE} went from ${was ?? "nothing"} to ${is}. Each of their operators has to install it by hand. Send them the line below.\n`,
    )
  else if (changed !== "")
    process.stderr.write(
      `Since the last release these files changed, which reach a Linux worker only by an installation by hand:\n  ${changed.replaceAll("\n", "\n  ")}\nIf the worker's program now needs one of these changes, raise the number in ${HOST_FILE} and release again: until then workers install this release without them.\n`,
    )
}

const describe = (publicKey: string) => ({
  releaseKey: publicKey,
  words: releaseKeyWordsOf(keyIdOf(publicKey)).join(" "),
})

const readKey = (file: string) => {
  const pem = readFileSync(file === "-" ? 0 : file, "utf8")
  try {
    return importPrivateKey(pem)
  } catch {
    throw new Error(
      "What it was given is no release key. It has to be the whole file, with its lines.",
    )
  }
}

const release = async (remote: string, keyFile: string, name: string) => {
  const pair = readKey(keyFile)
  const repository = resolve(await git(["rev-parse", "--absolute-git-dir"]))
  if ((await git(["rev-parse", "--is-shallow-repository"])) === "true")
    throw new Error("This clone has only part of the history. Run `git fetch --unshallow` first.")
  const url = await addressOf(remote)
  const commit = await git(["rev-parse", "--verify", "--end-of-options", `${name}^{commit}`])
  // The version before this one calls it (SPEC §5.8).
  await git(["cat-file", "-e", `${commit}:apps/worker/install.sh`])
  const held = await git(["cat-file", "blob", `${commit}:${KEY_FILE}`]).catch(() => null)
  if (held !== pair.publicKey)
    throw new Error(
      `Nothing was released. ${KEY_FILE} in commit ${commit.slice(0, 12)} ${held === null ? "is missing" : "holds another key than the one you sign with"}. A worker that is installed from this commit trusts the key in that file, and would refuse your updates. If this is a fork, its first release needs your own key there; so does the first one after you changed the key. In your copy, on the branch you release from:\n\n${putKey(pair.publicKey)}\nThen release again. If you wanted to go back to an earlier commit, undo what came after it with \`git revert\`, and release that.`,
    )
  if ((await hostOf(commit)) === null)
    throw new Error(
      `Nothing was released. ${HOST_FILE} in commit ${commit.slice(0, 12)} is missing or holds no number, so no Linux worker would install it.`,
    )
  const odd = (await git(["ls-tree", "-r", "--full-tree", commit]))
    .split("\n")
    .find((line) => !/^100[67][45][45] blob /.test(line))
  if (odd !== undefined)
    throw new Error(`Workers take only plain files, no links or submodules: ${odd}`)

  const work = mkdtempSync(join(tmpdir(), "schwartz-release-"))
  try {
    // A repository with nothing but this commit's history, so that no other branch gets out.
    const bare = join(work, "repo.git")
    const format = await git(["rev-parse", "--show-object-format"])
    await git(["init", "--quiet", "--bare", `--object-format=${format}`, bare])
    // fsck, as workers do it: better refused here than on every machine.
    const fetch = ["-c", "transfer.fsckObjects=true", "fetch", "--quiet", "--no-tags"]
    await git([...fetch, repository, `+${commit}:${UPDATE_REF}`], { cwd: bare })
    await git(["symbolic-ref", "HEAD", UPDATE_REF], { cwd: bare })
    const file = join(work, "bundle")
    await git(["bundle", "create", "--quiet", file, "HEAD", UPDATE_REF], { cwd: bare })
    const hash = createHash("sha256")
    await pipeline(createReadStream(file), hash)
    const update = signObject(pair, {
      kind: "worker-update" as const,
      commit,
      bundle: hash.digest("hex"),
      size: statSync(file).size,
      signedAt: new Date().toISOString(),
      releaseKey: pair.publicKey,
    })
    writeFileSync(join(work, "update.json"), JSON.stringify(update))

    // One push for the code and the release: both arrive or neither. The commit goes to main unless
    // main has it already, as when the owner goes back to an earlier one.
    const files: Array<string> = []
    for (const name of ["bundle", "update.json"]) {
      const blob = await git(["hash-object", "-w", "--no-filters", join(work, name)], { cwd: bare })
      files.push(`100644 blob ${blob}\t${name}\n`)
    }
    const tree = await git(["mktree"], { cwd: bare, input: files.join("") })
    // The push token goes along from the first request on: whoever has it does not wait for readers.
    const credential = await git(["credential", "fill"], { input: `url=${url}\n\n` })
    const [user, token] = ["username", "password"].map(
      (name) => new RegExp(`^${name}=(.*)$`, "m").exec(credential)?.[1] ?? "",
    )
    const settings = Number(process.env["GIT_CONFIG_COUNT"] ?? 0)
    const env = {
      ...process.env,
      GIT_CONFIG_COUNT: `${settings + 1}`,
      [`GIT_CONFIG_KEY_${settings}`]: "http.extraHeader",
      [`GIT_CONFIG_VALUE_${settings}`]: `Authorization: Basic ${Buffer.from(`${user}:${token}`).toString("base64")}`,
    }
    await git([...fetch, url, "+refs/heads/main:refs/node/main"], { cwd: bare, env })
    const missing = await git(["rev-list", "--max-count=1", commit, "^refs/node/main"], {
      cwd: bare,
    })
    // Whoever has the push token can add commits there. The owner is the one to know theirs.
    const others = await git(["rev-list", "--count", "refs/node/main", `^${commit}`], { cwd: bare })
    if (others !== "0")
      process.stderr.write(
        `The node's main holds ${others} commit${others === "1" ? "" : "s"} that this release does not. That is right if you go back to an earlier version. If you did not push them, someone else has the push token: run \`repository token\` on the node.\n`,
      )
    await sayWhatStays(bare, commit, await offeredBy(url).catch(() => ""))
    const code = missing === "" ? [] : [`${commit}:refs/heads/main`]
    await git(["push", "--quiet", "--atomic", url, ...code, `+${tree}:${RELEASE_REF}`], {
      cwd: bare,
      env,
    })
    await git(["credential", "approve"], { input: `${credential}\n\n` })

    const id = updateIdOf(update)
    if (!(await offeredBy(url)).includes(update.signature))
      throw new Error(
        "The release was pushed, but the node does not offer it. Its log says why. Is this key the node's RELEASE_KEY?",
      )
    return { id, installLine: showLine(url, commit), ...update }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

const main = async (): Promise<unknown> => {
  const args = process.argv.slice(2)
  const [command, file] = args
  if (command === "keygen" && file !== undefined && args.length === 2) {
    // Git does not ignore it, and one `git add` too many would publish it.
    const inside = await git(["rev-parse", "--is-inside-work-tree"], {
      cwd: dirname(resolve(file)),
    }).catch(() => "")
    if (inside === "true")
      throw new Error(`${resolve(file)} is inside a clone. Name a place outside it.`)
    const pair = generateKeyPair()
    writeFileSync(file, exportPrivateKey(pair), { flag: "wx", mode: 0o600 })
    process.stderr.write(
      `Now put its public half into the code, in your copy, on the branch you release from:\n\n${putKey(pair.publicKey)}\n`,
    )
    return describe(pair.publicKey)
  }
  if (command === "release" && args[2] === "--key" && args.length <= 5) {
    const [remote, key, commit = "HEAD"] = [args[1], args[3], args[4]]
    if (remote !== undefined && key !== undefined) return release(remote, key, commit)
  }
  if (command === "line" && file !== undefined && args.length <= 3) {
    const url = await addressOf(file)
    const commit = await git([
      ...["rev-parse", "--verify", "--end-of-options"],
      `${args[2] ?? "HEAD"}^{commit}`,
    ])
    // Only to compare: what the node says never chooses the commit.
    if (!(await offeredBy(url)).includes(`"${commit}"`))
      throw new Error(
        `The node does not offer commit ${commit} now, so nobody could install it. Name the one you released last.`,
      )
    return { installLine: showLine(url, commit) }
  }
  throw new Error(USAGE)
}

main().then(
  (value) => void process.stdout.write(`${JSON.stringify(value)}\n`),
  (e: Error & { stderr?: string }) => {
    process.stderr.write(`${e.stderr?.trim() || e.message}\n`)
    process.exitCode = 1
  },
)
