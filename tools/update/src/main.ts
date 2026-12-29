/**
 * The owner's side of worker updates (SPEC §4.16, §5.9). Runs where the release key is, which is not
 * the node. See `USAGE`.
 */
import { execFileSync } from "node:child_process"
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
import { join, resolve } from "node:path"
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
  keygen <file>                              make a release key. Keep it off the node, and back it up
  release <node> --key <file> [<commit>]     sign a commit (default: HEAD) of the repository in the
                                             current directory, and push it to the node's repository
                                             as what its workers should run. <node> is a git remote
                                             or an address; with \`--key -\` the key comes from stdin`

const git = (args: ReadonlyArray<string>, cwd = process.cwd(), input?: string): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: Number.POSITIVE_INFINITY,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    ...(input === undefined ? {} : { input }),
  }).trim()

const describe = (publicKey: string) => ({
  releaseKey: publicKey,
  words: releaseKeyWordsOf(keyIdOf(publicKey)).join(" "),
})

const release = async (remote: string, keyFile: string, name: string) => {
  const pair = importPrivateKey(readFileSync(keyFile === "-" ? 0 : keyFile, "utf8"))
  const repository = resolve(git(["rev-parse", "--absolute-git-dir"]))
  if (git(["rev-parse", "--is-shallow-repository"]) === "true")
    throw new Error("This clone has only part of the history. Run `git fetch --unshallow` first.")
  const url = git(["ls-remote", "--get-url", "--", remote])
  if (!/^https?:\/\//.test(url)) throw new Error(`${remote} is not the address of a node: ${url}`)
  const commit = git(["rev-parse", "--verify", "--end-of-options", `${name}^{commit}`])
  // The version before this one calls it (SPEC §5.8).
  git(["cat-file", "-e", `${commit}:apps/worker/install.sh`])
  const odd = git(["ls-tree", "-r", "--full-tree", commit])
    .split("\n")
    .find((line) => !/^100[67][45][45] blob /.test(line))
  if (odd !== undefined)
    throw new Error(`Workers take only plain files, no links or submodules: ${odd}`)

  const work = mkdtempSync(join(tmpdir(), "schwartz-release-"))
  try {
    // A repository with nothing but this commit's history, so that no other branch gets out.
    const bare = join(work, "repo.git")
    const format = git(["rev-parse", "--show-object-format"])
    git(["init", "--quiet", "--bare", `--object-format=${format}`, bare])
    // fsck, as workers do it: better refused here than on every machine.
    const fetch = ["-c", "transfer.fsckObjects=true", "fetch", "--quiet", "--no-tags"]
    git([...fetch, repository, `+${commit}:${UPDATE_REF}`], bare)
    git(["symbolic-ref", "HEAD", UPDATE_REF], bare)
    const file = join(work, "bundle")
    git(["bundle", "create", "--quiet", file, "HEAD", UPDATE_REF], bare)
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
    const blob = (path: string) => git(["hash-object", "-w", "--no-filters", path], bare)
    const files = ["bundle", "update.json"].map(
      (path) => `100644 blob ${blob(join(work, path))}\t${path}\n`,
    )
    const tree = git(["mktree"], bare, files.join(""))
    git([...fetch, url, "+refs/heads/main:refs/node/main"], bare)
    const missing = git(["rev-list", "--max-count=1", commit, "^refs/node/main"], bare) !== ""
    const code = missing ? [`${commit}:refs/heads/main`] : []
    git(["push", "--quiet", "--atomic", url, ...code, `+${tree}:${RELEASE_REF}`], bare)

    const id = updateIdOf(update)
    const offered = await (await globalThis.fetch(new URL(UPDATE_PATH, new URL(url).origin))).text()
    if (!offered.includes(update.signature))
      throw new Error("The release was pushed, but the node does not offer it. Its log says why.")
    return { id, commitToCompare: commit.slice(0, 20), ...update }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

const main = async (): Promise<unknown> => {
  const args = process.argv.slice(2)
  const [command, file] = args
  if (command === "keygen" && file !== undefined && args.length === 2) {
    const pair = generateKeyPair()
    writeFileSync(file, exportPrivateKey(pair), { flag: "wx", mode: 0o600 })
    return describe(pair.publicKey)
  }
  if (command === "release" && args[2] === "--key" && args.length <= 5) {
    const [remote, key, commit = "HEAD"] = [args[1], args[3], args[4]]
    if (remote !== undefined && key !== undefined) return release(remote, key, commit)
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
