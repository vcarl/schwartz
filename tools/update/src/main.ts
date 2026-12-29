/**
 * The owner's side of worker updates (SPEC §4.16, §5.8). Runs where the release key is, which is not
 * the node. It writes files and sends nothing anywhere. See `USAGE`.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  createReadStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { pipeline } from "node:stream/promises"
import {
  exportPrivateKey,
  generateKeyPair,
  importPrivateKey,
  keyIdOf,
  releaseKeyWordsOf,
  signObject,
  UPDATE_REF,
  updateIdOf,
} from "@schwartz/contracts"

const USAGE = `usage: node tools/update/src/main.ts <command>
  keygen <file>                              make a release key. Keep it off the node, and back it up
  key <file>                                 print its public half and its twelve words again
  sign --key <file> --out <directory> [<commit>]
                                             sign a commit (default: HEAD) of the repository in the
                                             current directory, for the node's UPDATE_DIR`

const git = (args: ReadonlyArray<string>, cwd = process.cwd()): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

const describe = (publicKey: string) => ({
  releaseKey: publicKey,
  words: releaseKeyWordsOf(keyIdOf(publicKey)).join(" "),
})

const sign = async (keyFile: string, out: string, name: string) => {
  const pair = importPrivateKey(readFileSync(keyFile, "utf8"))
  const repository = resolve(git(["rev-parse", "--absolute-git-dir"]))
  if (git(["rev-parse", "--is-shallow-repository"]) === "true")
    throw new Error("This clone has only part of the history. Run `git fetch --unshallow` first.")
  const commit = git(["rev-parse", "--verify", "--end-of-options", `${name}^{commit}`])
  // The version before this one calls it (SPEC §5.8).
  git(["cat-file", "-e", `${commit}:apps/worker/install.sh`])
  const odd = git(["ls-tree", "-r", "--full-tree", commit])
    .split("\n")
    .find((line) => !/^100[67][45][45] blob /.test(line))
  if (odd !== undefined)
    throw new Error(`Workers take only plain files, no links or submodules: ${odd}`)

  mkdirSync(out, { recursive: true })
  const work = mkdtempSync(join(out, ".signing-"))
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
    const bundle = hash.digest("hex")
    const update = signObject(pair, {
      kind: "worker-update" as const,
      commit,
      bundle,
      size: statSync(file).size,
      signedAt: new Date().toISOString(),
      releaseKey: pair.publicKey,
    })
    renameSync(file, join(out, `${bundle}.bundle`))
    writeFileSync(join(work, "update.json"), `${JSON.stringify(update)}\n`)
    renameSync(join(work, "update.json"), join(out, "update.json"))
    return { id: updateIdOf(update), ...update }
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
  if (command === "key" && file !== undefined && args.length === 2)
    return describe(importPrivateKey(readFileSync(file, "utf8")).publicKey)
  if (command === "sign" && args[1] === "--key" && args[3] === "--out" && args.length <= 6) {
    const [key, out, commit = "HEAD"] = [args[2], args[4], args[5]]
    if (key !== undefined && out !== undefined) return sign(key, out, commit)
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
