/** docs/JOIN.md and its reference as data: the tests run what they say, so a wrong step fails them. */
import { execFile } from "node:child_process"
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { createServer as createHttps, type Server } from "node:https"
import { join } from "node:path"
import { promisify } from "node:util"
import { ROOT } from "./harness.ts"

const run = promisify(execFile)

const guide = Promise.all(
  ["docs/JOIN.md", "docs/JOIN-REFERENCE.md"].map((file) => readFile(join(ROOT, file), "utf8")),
).then((files) => files.join("\n"))

/** The `index`th fenced block under the heading `title` (`##` or `###`), as lines. */
export const guideBlock = async (title: string, index = 0): Promise<Array<string>> => {
  const lines = (await guide).split("\n")
  const start = lines.findIndex((l) => /^#{2,3} /.test(l) && l.replace(/^#+ /, "") === title)
  if (start < 0) throw new Error(`the guide has no heading "${title}"`)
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
  if (block === undefined) throw new Error(`the guide has no block ${index} under "${title}"`)
  return block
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

/** Releases what is checked out in `repository`, as the owner does (README, Worker updates). */
export const publishUpdate = async (
  repository: string,
  keyFile: string,
  node: string,
): Promise<{ readonly id: string; readonly commit: string; readonly installLine: string }> => {
  const tool = (...args: Array<string>) =>
    run(process.execPath, [join(ROOT, "tools/update/src/main.ts"), ...args], { cwd: repository })
  return JSON.parse((await tool("release", node, "--key", keyFile)).stdout)
}

const commit = async (dir: string, message: string, file: string) => {
  const git = (...args: Array<string>) =>
    run(
      "git",
      [
        ...["-c", "user.name=Owner", "-c", "user.email=owner@example.org"],
        ...["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
      ],
      { cwd: dir },
    )
  await git("add", file)
  await git("commit", "--quiet", "-m", message, file)
  return dir
}

/** The owner's copy of this repository, with their release key in it (README, Worker updates). */
export const ownersCopy = async (dir: string, releaseKey: string): Promise<string> => {
  await run("git", ["clone", "--quiet", ROOT, dir])
  await writeFile(join(dir, "apps/worker/release.pub"), `${releaseKey}\n`)
  return commit(dir, "our release key", "apps/worker/release.pub")
}

/** One more commit there, which changes the worker's program but not what it does. */
export const nextVersion = async (dir: string): Promise<string> => {
  await appendFile(join(dir, "apps/worker/src/main.ts"), "// The next version.\n")
  return commit(dir, "the next version", "apps/worker/src/main.ts")
}

/** The digests that `runtime add-supported` registers. */
export const supportedBuilds = async (): Promise<Array<string>> =>
  [
    ...(await readFile(join(ROOT, "apps/worker/image/runtimes.txt"), "utf8")).matchAll(
      /^build \S+ (\S+)$/gm,
    ),
  ].map((m) => m[1] ?? "")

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
