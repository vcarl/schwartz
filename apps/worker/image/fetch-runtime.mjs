/**
 * Unpacks one runtime build: `node fetch-runtime.mjs <directory> <url> <sha256> [<url> <sha256>]...`
 * Every archive goes into the same directory, which must not exist, without its top folder.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  createReadStream,
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"

const [directory = "", ...archives] = process.argv.slice(2)
if (directory === "" || archives.length === 0 || archives.length % 2 !== 0)
  throw new Error("usage: fetch-runtime.mjs <directory> <url> <sha256> [<url> <sha256>]...")

const target = resolve(directory)
mkdirSync(dirname(target), { recursive: true })
const work = mkdtempSync(`${target}.`)
try {
  mkdirSync(join(work, "build"))
  for (let i = 0; i < archives.length; i += 2) {
    const [url, sha256] = archives.slice(i, i + 2)
    if (!url.startsWith("https://")) throw new Error(`${url} is not HTTPS`)
    process.stderr.write(`downloading ${url}\n`)
    const response = await fetch(url)
    if (!response.ok || response.body === null)
      throw new Error(`HTTP ${response.status} for ${url}`)
    const file = join(work, "archive.tar.gz")
    await pipeline(Readable.fromWeb(response.body), createWriteStream(file))
    const hash = createHash("sha256")
    await pipeline(createReadStream(file), hash)
    const got = hash.digest("hex")
    if (got !== sha256) throw new Error(`${url} has SHA-256 ${got}, expected ${sha256}`)
    execFileSync("tar", ["-xzf", file, "-C", join(work, "build"), "--strip-components=1"])
  }
  renameSync(join(work, "build"), target)
} finally {
  rmSync(work, { recursive: true, force: true })
}
