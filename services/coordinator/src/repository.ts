/**
 * The node's git repository (SPEC §5.9): what makes it, who may push, git's server program behind
 * HTTP, and the signed update that the owner pushed. Nothing else on the node knows about git.
 */

import { accessSync, constants } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { gunzip } from "node:zlib"
import { RELEASE_REF } from "@schwartz/contracts"
import { ByteSize, Config, Data, Deferred, Effect, Fiber, FileSystem, Option, Stream } from "effect"
import {
  HttpIncomingMessage,
  HttpRouter,
  type HttpServerRequest,
  HttpServerResponse,
} from "effect/http"
import { ChildProcess, type ChildProcessSpawner } from "effect/process"
import { SqlClient } from "effect/sql"
import { iso, now, OwnerError } from "./node.ts"
import { newToken, shaOf } from "./token.ts"

const MAIN = "refs/heads/main"
const READ_BYTES = 4 * 1024 * 1024
export const PUSH_BYTES = 512 * 1024 * 1024
const READERS = 8
const PUSHERS = 2
const TIME_LIMIT = "10 minutes"
/** For git to tidy up after a push that broke off. */
const ENDING = "10 seconds"

const HOOKS = join(import.meta.dirname, "../hooks")
/** Git passes over a hook that it cannot run, and would then let any ref in. */
const hookRuns = Effect.sync(() => {
  try {
    accessSync(join(HOOKS, "pre-receive"), constants.X_OK)
    return true
  } catch {
    return false
  }
})

const repositoryDir = Config.NonEmptyString("REPOSITORY_DIR")

/** Nothing of the host's git settings, and none of the variables that would point git elsewhere. */
const ENV = {
  PATH: process.env["PATH"],
  HOME: "/nonexistent",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
}

/** These win over the repository's own configuration, and reach the programs that git starts. */
const SETTINGS = Object.entries({
  // Only `pre-receive` is there, which decides what a push may write.
  "core.hooksPath": HOOKS,
  "transfer.fsckObjects": "true",
  "receive.denyDeletes": "true",
  "receive.denyNonFastForwards": "true",
  "receive.maxInputSize": PUSH_BYTES,
  // Cleaning up belongs to the push that caused it, not to a process that outlives it.
  "gc.autoDetach": "false",
  "maintenance.autoDetach": "false",
}).flatMap(([name, value]) => ["-c", `${name}=${value}`])

class GitFailed extends Data.TaggedError("GitFailed")<{
  readonly message: string
  readonly exitCode: number
}> {}

/** What a git command prints. `env` defaults to one that knows nothing of this host. */
const git = Effect.fnUntraced(function* (
  args: ReadonlyArray<string>,
  env: Record<string, string | undefined> = ENV,
) {
  const child = yield* ChildProcess.make("git", [...SETTINGS, ...args], {
    env,
    stdin: "ignore",
    // On the terminal of the owner, whom `create` may have to ask for a password.
    detached: false,
  })
  const text = (from: typeof child.stdout) => Stream.mkString(Stream.decodeText(from))
  const [out, err] = yield* Effect.all([text(child.stdout), text(child.stderr)], {
    concurrency: 2,
  })
  const exitCode = yield* child.exitCode
  if (exitCode !== 0) return yield* new GitFailed({ message: err.trim(), exitCode })
  return out.trim()
}, Effect.scoped)

/**
 * Makes the repository from any clone, or the address of one, with what is checked out there as main.
 * Its hash is the source's: git cannot push between two kinds.
 */
export const createRepository = Effect.fnUntraced(
  function* (from: string) {
    const fs = yield* FileSystem.FileSystem
    const dir = resolve(yield* repositoryDir)
    // An empty directory will do, but not a mount point, which nothing can be renamed to.
    if ((yield* fs.exists(dir)) && (yield* fs.readDirectory(dir)).length > 0)
      return yield* new OwnerError({ message: `${dir} already exists` })
    // Made next to it and then renamed, so that a try that fails leaves nothing.
    yield* fs.makeDirectory(dirname(dir), { recursive: true })
    const work = yield* fs.makeTempDirectoryScoped({
      directory: dirname(dir),
      prefix: `${basename(dir)}.new-`,
    })
    const made = join(work, "repository")
    // Asking for a password, or reading a file, is up to the owner's own git settings here.
    // `--no-local`: a plain copy would bring along what is only on other branches.
    const only = ["--bare", "--no-local", "--single-branch", "--no-tags", "--template="]
    yield* git(["clone", "--quiet", ...only, "--", from, made], process.env)
    const inside = (...args: Array<string>) => git([`--git-dir=${made}`, ...args])
    if ((yield* inside("rev-parse", "--is-shallow-repository")) === "true")
      return yield* new OwnerError({
        message: `${from} has only part of the history: run \`git fetch --unshallow\` there first`,
      })
    const commit = yield* inside("rev-parse", "--verify", "HEAD^{commit}")
    yield* inside("update-ref", MAIN, commit)
    // At the commit itself: no push may choose what a plain clone checks out (SPEC §5.9).
    yield* inside("update-ref", "--no-deref", "HEAD", commit)
    const branches = yield* inside("for-each-ref", "--format=%(refname)", "refs/heads")
    for (const branch of branches.split("\n"))
      if (branch !== MAIN) yield* inside("update-ref", "-d", branch)
    // It may hold a password.
    yield* inside("config", "--remove-section", "remote.origin")
    yield* fs.rename(made, dir)
    return { repository: dir, commit }
  },
  Effect.scoped,
  Effect.catchTag("GitFailed", ({ message }) => new OwnerError({ message })),
)

/** Ends the token before it. Shown once, here (SPEC §5.9). */
export const createPushToken = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const token = newToken()
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`DELETE FROM push_tokens`
      yield* sql`INSERT INTO push_tokens ${sql.insert({
        tokenSha: shaOf(token),
        createdAt: iso(yield* now),
      })}`
    }),
  )
  return { token }
})

export const revokePushToken = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const revoked = yield* sql`DELETE FROM push_tokens RETURNING 1`
  return { revoked: revoked.length }
})

/** The password of HTTP Basic authentication. The user name says nothing. */
const mayPush = Effect.fnUntraced(function* (authorization: string) {
  const sql = yield* SqlClient.SqlClient
  const basic = /^basic ([A-Za-z0-9+/=]+)$/i.exec(authorization)?.[1] ?? ""
  const password = Buffer.from(basic, "base64").toString().split(":").slice(1).join(":")
  return (yield* sql`SELECT 1 FROM push_tokens WHERE token_sha = ${shaOf(password)}`).length > 0
})

/** Where the bundle on offer is kept: with the repository, not where the system cleans up. */
export const offeredBundle = Config.map(repositoryDir, (dir) => join(dir, "offered.bundle"))

/** What the owner released last, unchecked (SPEC §5.9). */
export interface Release {
  /** Names these contents: another release has another. */
  readonly version: string
  /** Empty if there is none that could be an update. */
  readonly updateJson: string
  /** In bytes, unpacked. 0 if there is no bundle. */
  readonly bundleSize: number
  readonly bundle: Stream.Stream<Uint8Array, unknown, ChildProcessSpawner.ChildProcessSpawner>
}

const UPDATE_BYTES = 16 * 1024

/** Null if there is none, or no repository. */
export const lastRelease = Effect.gen(function* () {
  const dir = Option.getOrNull(yield* Config.option(repositoryDir))
  if (dir === null) return null
  const inside = (...args: Array<string>) => git([`--git-dir=${dir}`, ...args])
  const version = yield* inside("for-each-ref", "--format=%(objectname)", RELEASE_REF)
  if (version === "") return null
  const file = `${version}:update.json`
  const updateJson = yield* inside("cat-file", "-s", file).pipe(
    Effect.flatMap((size) =>
      Number(size) > UPDATE_BYTES ? Effect.succeed("") : inside("cat-file", "blob", file),
    ),
    Effect.catchTag("GitFailed", () => Effect.succeed("")),
  )
  // Asked first: a few bytes in the repository can unpack to a file that fills the disk.
  const bundleSize = yield* inside("cat-file", "-s", `${version}:bundle`).pipe(
    Effect.map(Number),
    Effect.catchTag("GitFailed", () => Effect.succeed(0)),
  )
  const bundle = Stream.unwrap(
    ChildProcess.make("git", [`--git-dir=${dir}`, "cat-file", "blob", `${version}:bundle`], {
      env: ENV,
      stdin: "ignore",
      stderr: "inherit",
    }).pipe(Effect.map((child) => child.stdout)),
  )
  return { version, updateJson, bundleSize, bundle } satisfies Release
})

export const mainContains = Effect.fnUntraced(function* (commit: string) {
  const dir = yield* repositoryDir
  return yield* git([`--git-dir=${dir}`, "merge-base", "--is-ancestor", commit, MAIN]).pipe(
    Effect.as(true),
    Effect.catchTag("GitFailed", () => Effect.succeed(false)),
  )
})

/**
 * A git command that writes `HEAD`. One that was killed can leave its lock, which we do not delete:
 * nothing shows that no git still runs that owns it (SPEC §5.9).
 */
const writeHead = Effect.fnUntraced(function* (...args: ReadonlyArray<string>) {
  const dir = resolve(yield* repositoryDir)
  yield* git([`--git-dir=${dir}`, ...args]).pipe(
    Effect.mapError((e) =>
      e._tag === "GitFailed" && e.message.includes("HEAD.lock': File exists")
        ? new GitFailed({
            exitCode: e.exitCode,
            message: `a git that was killed has probably left its lock. Make sure that no git uses the repository, then delete ${join(dir, "HEAD.lock")} (${e.message})`,
          })
        : e,
    ),
  )
})

/** Makes a plain clone check out this commit. */
export const checkOutForClones = (commit: string) =>
  writeHead("update-ref", "--no-deref", "HEAD", commit)

/** No push can write it. */
const NOTHING = "refs/schwartz/nothing"

/**
 * In a repository from before SPEC §5.9 said otherwise, `HEAD` follows `main`, and so whoever pushes.
 * What this program runs from is the owner's choice.
 */
const stopFollowingMain = Effect.fnUntraced(function* (dir: string) {
  // It may be made while this program runs, and then follows none.
  if (!(yield* (yield* FileSystem.FileSystem).exists(join(dir, "HEAD")))) return
  const follows = yield* git([`--git-dir=${dir}`, "symbolic-ref", "--quiet", "HEAD"]).pipe(
    Effect.as(true),
    // Only this code says that it follows none.
    Effect.catchIf(
      (e) => e._tag === "GitFailed" && e.exitCode === 1,
      () => Effect.succeed(false),
    ),
  )
  if (!follows) return
  const here = yield* git(["-C", import.meta.dirname, "rev-parse", "--verify", "HEAD"]).pipe(
    Effect.catchTag("GitFailed", () => Effect.succeed("")),
  )
  if (here !== "" && (yield* mainContains(here))) return yield* checkOutForClones(here)
  yield* writeHead("symbolic-ref", "HEAD", NOTHING)
  yield* Effect.logWarning(
    "a plain clone of the node's repository checks out nothing until the first release, because `main` does not contain the commit that this node runs (docs/NODE.md, Release to workers)",
  )
})

const answer = (status: number, text: string, headers = {}) =>
  HttpServerResponse.text(`${text}\n`, { status, headers })
const notFound = answer(404, "This node hosts no code here.")

/** The whole request, unpacked, unless that is too much for one who only reads. */
const readBody = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest) {
  const body = yield* request.arrayBuffer.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(READ_BYTES)),
    Effect.mapError(() => answer(413, "The request is too large.")),
    Effect.timeoutOrElse({
      duration: "1 minute",
      orElse: () => Effect.fail(answer(408, "The request took too long.")),
    }),
  )
  if (request.headers["content-encoding"] === undefined) return new Uint8Array(body)
  return yield* Effect.callback<Uint8Array, HttpServerResponse.HttpServerResponse>((resume) =>
    gunzip(body, { maxOutputLength: READ_BYTES }, (e, unpacked) =>
      resume(
        e === null
          ? Effect.succeed(unpacked)
          : Effect.fail(
              (e as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE"
                ? answer(413, "The request is too large.")
                : answer(400, "The request is not gzip."),
            ),
      ),
    ),
  )
})

/** Splits a CGI program's output into status, headers and body (RFC 3875 §6). */
const cgiResponse = Effect.fnUntraced(function* <E>(output: Stream.Stream<Uint8Array, E>) {
  const pull = yield* Stream.toPull(output)
  let head = Buffer.alloc(0)
  let end = -1
  while (end < 0) {
    if (head.length > 16 * 1024) return yield* Effect.die("git http-backend sent no headers")
    const more = yield* Effect.catchCause(pull, () => Effect.die("git http-backend did not answer"))
    head = Buffer.concat([head, ...more])
    end = head.indexOf("\r\n\r\n")
  }
  const headers: Record<string, string> = {}
  for (const line of head.subarray(0, end).toString("latin1").split("\r\n")) {
    const colon = line.indexOf(":")
    headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim()
  }
  const { status, ...rest } = headers
  const body = Stream.concat(
    Stream.succeed<Uint8Array>(head.subarray(end + 4)),
    Stream.fromPull(Effect.succeed(pull)),
  )
  return { status: status === undefined ? 200 : Number.parseInt(status, 10), headers: rest, body }
})

/**
 * The three requests of git's smart HTTP protocol, and nothing else. `pushed` runs after each push,
 * before git on the other side hears that it is over.
 * ponytail: readers share their places, so 8 slow ones keep others out for up to 10 minutes. Limit
 * them by address too if that happens; workers never come here.
 */
export const layerRepository = (pushed: Effect.Effect<void>) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      let dir = Option.getOrNull(yield* Config.option(repositoryDir))
      const running = { read: 0, push: 0 }
      // What a node that was killed in mid-push left behind. No push takes an hour.
      if (dir !== null)
        yield* git([`--git-dir=${dir}`, "prune", "--expire=1.hour.ago"]).pipe(
          Effect.catch((e) => Effect.logWarning(`the repository was not tidied: ${String(e)}`)),
        )
      // By now a release that is on offer has set it.
      if (dir !== null)
        yield* stopFollowingMain(dir).pipe(
          Effect.catch((e) => {
            // The workers' jobs do not depend on it.
            dir = null
            return Effect.logError(
              `the repository is not served until the node is started again, because a push could choose what a clone gets: ${String(e)}`,
            )
          }),
        )

      const serve = (request: HttpServerRequest.HttpServerRequest, path: string, service: string) =>
        Effect.gen(function* () {
          if (dir === null || !/^git-(upload|receive)-pack$/.test(service)) return notFound
          const pushing = service === "git-receive-pack"
          const { headers, method } = request
          const { authorization } = headers
          const owner = authorization !== undefined && (yield* mayPush(authorization))
          if (pushing && !owner)
            return answer(401, "Pushing takes the node's push token, as the password.", {
              "www-authenticate": 'Basic realm="the push token, as the password"',
            })
          if (pushing && !(yield* hookRuns)) {
            yield* Effect.logError(`no push is taken: ${HOOKS}/pre-receive must be executable`)
            return answer(500, "The node cannot check what is pushed. Its log says why.")
          }
          const post = method === "POST"
          // The owner reads from the places for pushes too: strangers must not hold up a release.
          const kind = owner ? "push" : "read"
          // Taken in one step with the check. A place is free again once the request is over, or its
          // process: a client who does not take the answer keeps the request open.
          let taken = false
          const free = Effect.sync(() => {
            if (taken) running[kind]--
            taken = false
          })
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              taken = running[kind] < (kind === "push" ? PUSHERS : READERS)
              if (taken) running[kind]++
            }),
            () => free,
          )
          if (!taken)
            return answer(503, "Too many others are at it. Try again in a minute.", {
              "retry-after": "60",
            })
          const body = post && !pushing ? yield* readBody(request) : new Uint8Array()
          const allRead = yield* Deferred.make<void>()
          const breakOff = yield* Deferred.make<void>()
          // Whatever goes wrong with it, git sees the end of its input.
          const push = request.stream.pipe(
            Stream.interruptWhen(Deferred.await(breakOff)),
            Stream.catchCause(() => Stream.empty),
            Stream.ensuring(Deferred.succeed(allRead, undefined)),
          )
          const command = ChildProcess.make(
            "git",
            [...SETTINGS, "-c", `http.receivepack=${pushing}`, "http-backend"],
            {
              env: {
                ...ENV,
                PATH_TRANSLATED: `${dir}${path}`,
                GIT_HTTP_EXPORT_ALL: "1",
                REQUEST_METHOD: method,
                QUERY_STRING: post ? "" : `service=${service}`,
                CONTENT_TYPE: post ? `application/x-${service}-request` : "",
                CONTENT_LENGTH: !pushing ? String(body.length) : undefined,
                GIT_PROTOCOL: /^version=[12]$/.exec(headers["git-protocol"] ?? "")?.[0],
              },
              stdin: post && pushing ? push : Stream.make(body),
              stderr: "inherit",
              forceKillAfter: "10 seconds",
            },
          )
          // The process belongs to the request, and ends with it.
          const child = yield* command
          // Git removes what it took in of a push only if it ends by itself, not on a signal. So its
          // input ends first, and the signal comes only if that does not help.
          const breakOffPush = Deferred.succeed(breakOff, undefined).pipe(
            Effect.andThen(Effect.timeout(child.exitCode, ENDING)),
            Effect.ignore,
          )
          const over = yield* child.exitCode.pipe(
            Effect.timeout(TIME_LIMIT),
            Effect.catch(() =>
              Effect.andThen(pushing ? breakOffPush : Effect.void, Effect.ignore(child.kill())),
            ),
            Effect.andThen(free),
            Effect.forkScoped,
          )
          if (pushing) yield* Effect.addFinalizer(() => breakOffPush)
          // Some proxies stop passing on a request once its answer begins (SPEC §5.9).
          if (post && pushing) yield* Effect.race(Deferred.await(allRead), Fiber.await(over))
          const { status, headers: answered, body: output } = yield* cgiResponse(child.stdout)
          return HttpServerResponse.stream(
            post && pushing ? Stream.ensuring(output, pushed) : output,
            { status, headers: answered },
          )
        }).pipe(Effect.catchIf(HttpServerResponse.isHttpServerResponse, Effect.succeed))

      yield* router.add("GET", "/schwartz.git/info/refs", (request) =>
        serve(
          request,
          "/info/refs",
          new URLSearchParams(request.url.split("?")[1]).get("service") ?? "",
        ),
      )
      yield* router.add("POST", "/schwartz.git/git-upload-pack", (request) =>
        serve(request, "/git-upload-pack", "git-upload-pack"),
      )
      yield* router.add("POST", "/schwartz.git/git-receive-pack", (request) =>
        serve(request, "/git-receive-pack", "git-receive-pack"),
      )
      // Not the console's page, which git would take for a broken repository.
      yield* router.add("*", "/schwartz.git/*", notFound)
    }),
  )
