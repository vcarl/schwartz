/** docs/JOIN.md as data: the tests run what it says, so a wrong step fails them. */
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { createServer as createHttps, type Server } from "node:https"
import { join } from "node:path"
import { promisify } from "node:util"
import { ROOT } from "./harness.ts"

const run = promisify(execFile)

const guide = readFile(join(ROOT, "docs/JOIN.md"), "utf8")

/** The `index`th fenced block under the heading `title` (`##` or `###`), as lines. */
export const guideBlock = async (title: string, index = 0): Promise<Array<string>> => {
  const lines = (await guide).split("\n")
  const start = lines.findIndex((l) => /^#{2,3} /.test(l) && l.replace(/^#+ /, "") === title)
  if (start < 0) throw new Error(`docs/JOIN.md has no heading "${title}"`)
  const blocks: Array<Array<string>> = []
  let open: Array<string> | null = null
  for (const line of lines.slice(start + 1)) {
    if (open === null && /^#{2,3} /.test(line)) break
    if (line.startsWith("```")) {
      if (open === null) open = []
      else {
        blocks.push(open)
        open = null
      }
    } else open?.push(line)
  }
  const block = blocks[index]
  if (block === undefined) throw new Error(`docs/JOIN.md has no block ${index} under "${title}"`)
  return block
}

/** Every inline code span of the bullet that starts with `**<label>:**`. */
export const guideSpans = async (label: string): Promise<Array<string>> => {
  const line = (await guide).split("\n").find((l) => l.startsWith(`- **${label}:**`))
  if (line === undefined) throw new Error(`docs/JOIN.md has no bullet "${label}"`)
  return [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? "")
}

/** A self-signed certificate for `host` (an IP address), and a server that answers some files. */
export const serveOverHttps = async (
  dir: string,
  host: string,
  files: Readonly<Record<string, Uint8Array>>,
): Promise<{ port: number; certFile: string; server: Server }> => {
  await mkdir(dir, { recursive: true })
  const key = join(dir, "key.pem")
  const certFile = join(dir, "cert.pem")
  await run("openssl", [
    ...["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"],
    ...["-keyout", key, "-out", certFile, "-days", "1", "-subj", `/CN=${host}`],
    ...["-addext", `subjectAltName=IP:${host}`],
  ])
  const server = createHttps(
    { key: await readFile(key), cert: await readFile(certFile) },
    (req, res) => {
      const body = files[req.url ?? ""]
      if (body === undefined) return void res.writeHead(404).end()
      res.writeHead(200, { "content-length": body.length })
      res.end(body)
    },
  )
  await new Promise<void>((r) => server.listen(0, "0.0.0.0", r))
  const address = server.address()
  return {
    port: typeof address === "object" && address !== null ? address.port : 0,
    certFile,
    server,
  }
}

/** Signs a commit of `repository` as the owner does, and puts it on the node (README, Worker updates). */
export const publishUpdate = async (
  repository: string,
  keyFile: string,
  updateDir: string,
): Promise<{ readonly id: string; readonly commit: string; readonly releaseKey: string }> => {
  const tool = (...args: Array<string>) =>
    run(process.execPath, [join(ROOT, "tools/update/src/main.ts"), ...args], { cwd: repository })
  if (!existsSync(keyFile)) await tool("keygen", keyFile)
  return JSON.parse((await tool("sign", "--key", keyFile, "--out", updateDir)).stdout)
}

/** This repository with one more commit, which changes the worker's program but not what it does. */
export const nextVersion = async (dir: string): Promise<string> => {
  await run("git", ["clone", "--quiet", ROOT, dir])
  await appendFile(join(dir, "apps/worker/src/main.ts"), "// The next version.\n")
  const git = (...args: Array<string>) =>
    run(
      "git",
      [
        ...["-c", "user.name=Owner", "-c", "user.email=owner@example.org"],
        ...["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
      ],
      { cwd: dir },
    )
  await git("commit", "--quiet", "-m", "the next version", "apps/worker/src/main.ts")
  return dir
}

export const docker = async (...args: Array<string>): Promise<string> =>
  (await run("docker", args, { maxBuffer: 64 * 1024 * 1024 })).stdout

/** Writes `files` into a directory, for a docker build context. */
export const writeContext = async (
  dir: string,
  files: Readonly<Record<string, string | Buffer>>,
) => {
  await mkdir(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content)
}
