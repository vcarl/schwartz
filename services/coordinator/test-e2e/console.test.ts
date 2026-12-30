/** Signup, pairing and the console API over HTTP, with a software authenticator (SPEC §4.2, §4.3). */
import type { ChildProcess } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  digestOf,
  encodeResult,
  fingerprintWordsOf,
  generateKeyPair,
  type ModelSpec,
  verifyObject,
} from "@schwartz/contracts"
import { FAKE_RUNTIME } from "@schwartz/contracts/fixtures"
import { layerDatabase } from "@schwartz/db-schema"
import { makeTestDatabase } from "@schwartz/db-schema/testing"
import { ConfigProvider, Effect, Exit, Layer, Scope } from "effect"
import { SqlClient } from "effect/sql"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type Browser, newBrowser, newPasskey } from "./authenticator.ts"
import {
  client,
  type Env,
  execCli,
  iso,
  jobFor,
  newModel,
  newWorker,
  run,
  runCli,
  s3,
  serve,
  type TestWorker,
  writeJson,
} from "./support.ts"

const directory = mkdtempSync(join(tmpdir(), "coordinator-console-"))
const file = (value: unknown) => writeJson(directory, value)
const scope = Effect.runSync(Scope.make())
let env: Env = {}
let server: ChildProcess | undefined
let base = ""
let node = ""
let publicKey = ""
const origin = () => `http://localhost:${new URL(base).port}`
const cli = <A>(...args: ReadonlyArray<string>) => runCli<A>(env, ...args)
const { post, send, poll } = client(() => ({ base, node }))
const browser = () => newBrowser(() => base, origin)

const query = (statement: string): Promise<ReadonlyArray<Record<string, unknown>>> =>
  Effect.runPromise(
    SqlClient.SqlClient.pipe(
      Effect.flatMap((sql) => sql.unsafe<Record<string, unknown>>(statement)),
      Effect.provide(
        layerDatabase.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))),
      ),
    ),
  )

beforeAll(async () => {
  const consoleDir = join(directory, "dist")
  mkdirSync(consoleDir)
  writeFileSync(join(consoleDir, "index.html"), "<!doctype html><title>console</title>")
  writeFileSync(join(consoleDir, "app.js"), "export {}")
  writeFileSync(join(consoleDir, ".env"), "hidden=1")
  mkdirSync(join(consoleDir, ".git"))
  writeFileSync(join(consoleDir, ".git", "config"), "hidden=1")
  writeFileSync(join(directory, "secret.txt"), "outside the build")
  env = {
    ...process.env,
    ...s3,
    DATABASE_URL: await Effect.runPromise(Scope.provide(makeTestDatabase, scope)),
    COORDINATOR_KEY_FILE: join(directory, "coordinator.pem"),
    CONSOLE_DIR: consoleDir,
    RELEASE_KEY: releaseKey,
    PUBLIC_URL: "https://coordinator.example:8080",
    TRUSTED_PROXY: "127.0.0.1",
  }
  const key = await cli<{ keyId: string; publicKey: string }>("keygen")
  node = key.keyId
  publicKey = key.publicKey
  await cli("migrate")
  await cli("runtime", "add", "fake", FAKE_RUNTIME.artifactDigest)
  ;({ server, base } = await serve(env))
})
afterAll(async () => {
  server?.kill("SIGTERM")
  await Effect.runPromise(Scope.close(scope, Exit.void))
})

interface Invite {
  readonly token: string
  readonly link: string
  readonly expiresAt: string
  readonly role: string
}
const invited = async (role: "owner" | "operator" = "operator") =>
  (await runCli<Invite>({ ...env, ORIGIN: origin() }, "invite", "--role", role)).token

const signUp = async (
  b: Browser,
  invite: string,
  handle: string,
  passkey = newPasskey(origin()),
) => {
  const asked = await b.post("sign-up/options", { invite, handle })
  if (asked.status !== 200) return { passkey, reply: asked }
  return {
    passkey,
    reply: await b.post("sign-up", { invite, response: passkey.create(asked.body.options) }),
  }
}
interface User extends Browser {
  readonly passkey: ReturnType<typeof newPasskey>
}
const user = async (handle: string, role: "owner" | "operator" = "operator"): Promise<User> => {
  const b = browser()
  const { passkey, reply } = await signUp(b, await invited(role), handle)
  expect(reply).toMatchObject({ status: 200, body: { handle, role } })
  return { ...b, passkey }
}

const releaseKey = generateKeyPair().publicKey
const tokenOf = async (u: User): Promise<string> => {
  const { command } = (await u.post("enrollment-tokens")).body
  return /--token=(\S+)/.exec(command)?.[1] ?? "no token"
}
/** Each from an address of its own, unless given: the whole suite shares one minute's limit. */
const enroll = async (
  worker: TestWorker,
  token: string | null,
  headers: Record<string, string> = {
    "x-forwarded-for": `2001:db8::${worker.workerId.slice(0, 4)}:${worker.workerId.slice(4, 8)}`,
  },
) => (await post("enroll", worker.enrollmentRequest(iso(), token), undefined, headers)).body
const statusOf = async (worker: TestWorker) => (await send(worker, "enrollment", {})).body
const pendingOf = async (u: User) => (await u.get("enrollments")).body
const begin = async (u: User, model: ModelSpec = newModel()) => {
  const worker = newWorker(node, model)
  await enroll(worker, await tokenOf(u))
  const [{ enrollmentId }] = (await pendingOf(u)).slice(-1)
  return { worker, path: `enrollments/${enrollmentId}` }
}
/** Asks for options and answers them, with this user's passkey unless given. */
const approve = async (u: User, path: string, passkey = u.passkey) => {
  const { options } = (await u.post(`${path}/options`)).body
  return u.post(path, { response: passkey.get(options) })
}
const paired = async (u: User, model?: ModelSpec) => {
  const { worker, path } = await begin(u, model)
  expect((await approve(u, `${path}/confirm`)).status).toBe(204)
  return worker
}

describe("accounts (SPEC §4.2)", () => {
  it("an invite makes one account, with its role, and the log names only the handle", async () => {
    const invite = await invited("owner")
    const first = browser()
    const asked = (await first.post("sign-up/options", { invite, handle: "ada" })).body.options
    // Sign-in names no credential, so the passkey must be one the browser can find by itself.
    expect(asked.authenticatorSelection).toMatchObject({
      residentKey: "required",
      userVerification: "required",
    })
    const reply = await first.post("sign-up", {
      invite,
      response: newPasskey(origin()).create(asked),
    })
    expect(reply).toMatchObject({ status: 200, body: { handle: "ada", role: "owner" } })
    expect(reply.setCookie).toMatch(/HttpOnly/i)
    expect(reply.setCookie).toMatch(/SameSite=Strict/i)
    expect((await first.get("session")).body).toEqual({ handle: "ada", role: "owner" })

    const again = await signUp(browser(), invite, "ada-two")
    expect(again.reply).toMatchObject({ status: 403, body: { _tag: "InviteRefused" } })
    const [entry] = await query(
      `SELECT entry->'payload' AS payload FROM log_entries WHERE entry->>'type' = 'operator-admitted'`,
    )
    expect(entry).toEqual({ payload: { handle: "ada" } })
  })

  it("prints an invite with its link, and makes none it cannot link to", async () => {
    const ask = (over: Env) => runCli<Invite>({ ...env, ...over }, "invite", "--role", "owner")
    const { token, link, expiresAt, role } = await ask({ ORIGIN: "https://console.example" })
    expect(link).toBe(`https://console.example/#/sign-up/${token}`)
    expect(role).toBe("owner")
    expect(Date.parse(expiresAt) - Date.now()).toBeGreaterThan(6.9 * 24 * 3600 * 1_000)
    expect((await ask({ ORIGIN: undefined, PORT: "8123" })).link).toMatch(
      /^http:\/\/localhost:8123\/#/,
    )
    const [before] = await query("SELECT count(*)::int AS n FROM invites")
    await expect(ask({ ORIGIN: undefined, PORT: "0" })).rejects.toThrow()
    expect(await query("SELECT count(*)::int AS n FROM invites")).toEqual([before])
  })

  it("refuses an expired or invented invite, and a handle that is taken", async () => {
    await user("taken")
    const b = browser()
    const invite = await invited()
    expect((await signUp(b, invite, "taken")).reply.body).toMatchObject({ reason: "handle-taken" })
    expect((await signUp(b, `${"A".repeat(21)}Q`, "someone")).reply.status).toBe(403)
    // It expires between the options and the answer.
    const { options } = (await b.post("sign-up/options", { invite, handle: "late" })).body
    await query("UPDATE invites SET expires_at = now() - interval '1 second' WHERE used_by IS NULL")
    const late = { invite, response: newPasskey(origin()).create(options) }
    expect((await b.post("sign-up", late)).body).toMatchObject({ _tag: "InviteRefused" })
    expect((await b.get("session")).status).toBe(401)
  })

  it("two people racing with one invite get one account", async () => {
    const invite = await invited()
    const replies = await Promise.all(
      ["race-a", "race-b"].map(async (h) => (await signUp(browser(), invite, h)).reply.status),
    )
    expect(replies.sort()).toEqual([200, 403])
    expect(await query("SELECT handle FROM operators WHERE handle LIKE 'race-%'")).toHaveLength(1)
  })

  it("signs in with the passkey, and out for good", async () => {
    const u = await user("signer")
    const cookie = u.cookie()
    expect(await u.post("sign-out")).toMatchObject({ status: 204 })
    u.setCookie(cookie)
    expect((await u.get("session")).status).toBe(401)

    const signIn = async (passkey: User["passkey"]) => {
      const { options } = (await u.post("sign-in/options")).body
      return u.post("sign-in", { response: passkey.get(options) })
    }
    expect((await signIn(newPasskey(origin()))).body).toMatchObject({ reason: "unknown-passkey" })
    expect((await signIn(u.passkey)).body).toEqual({ handle: "signer", role: "operator" })
    expect((await u.get("session")).status).toBe(200)

    await query("UPDATE sessions SET expires_at = now()")
    expect((await u.get("session")).status).toBe(401)
  })

  it("refuses a passkey used on another origin or without verifying the user", async () => {
    const elsewhere = newPasskey("http://localhost:1")
    const unverified = newPasskey(origin(), { verifiesUser: false })
    for (const [handle, passkey] of Object.entries({ elsewhere, unverified })) {
      const { reply } = await signUp(browser(), await invited(), handle, passkey)
      expect(reply, handle).toMatchObject({ status: 400, body: { reason: "not-verified" } })
    }
  })

  it("keeps invites, tokens and sessions only as digests", async () => {
    const invite = await invited()
    const u = await user("secrets")
    const token = await tokenOf(u)
    await enroll(newWorker(node, newModel()), token)
    const session = u.cookie().split("=")[1] ?? ""
    const tables = ["invites", "sessions", "enrollment_tokens", "enrollments", "log_entries"]
    const stored = await Promise.all(tables.map((t) => query(`SELECT t::text FROM ${t} t`)))
    for (const secret of [invite, token, session]) {
      expect(secret).toMatch(/^[\w-]{22}$/)
      expect(JSON.stringify(stored)).not.toContain(secret)
    }
  })
})

describe("what every request must show", () => {
  it("refuses a change from another origin, or from none", async () => {
    const u = await user("origin")
    for (const bad of ["https://evil.example", "null", "", `${origin()}.evil.example`]) {
      const reply = await u.post("enrollment-tokens", undefined, { origin: bad })
      expect(reply, bad).toMatchObject({ status: 403, body: { reason: "bad-origin" } })
    }
    expect((await u.post("sign-out", undefined, { origin: "https://evil.example" })).status).toBe(
      403,
    )
    expect((await u.get("session")).status).toBe(200)
  })

  it("needs a session for everything but signing up, in and out", async () => {
    const b = browser()
    for (const path of ["session", "enrollments", "workers", "tickets", "jobs", "usage", "events"])
      expect((await b.get(path)).status, path).toBe(401)
    for (const path of ["enrollment-tokens", "invites", `workers/${"a".repeat(12)}/drain`])
      expect((await b.post(path)).status, path).toBe(401)
  })

  it("refuses a body over 64 KiB and unknown fields", async () => {
    const b = browser()
    const response = { id: "A" }
    expect((await b.request("POST", "sign-in", { response, more: 1 })).status).toBe(400)
    const padded = { response: { id: "A".repeat(65 * 1024) } }
    expect((await b.request("POST", "sign-in", padded)).status).toBe(413)
  })

  it("limits each address, and each kind of request apart", async () => {
    const [greedy, other] = [browser(), browser()]
    const statuses: Array<number> = []
    // At most 40 fit across the turn of a minute.
    for (let i = 0; i < 41; i++) statuses.push((await greedy.post("sign-in/options")).status)
    expect(statuses.filter((s) => s === 200).length).toBeGreaterThanOrEqual(20)
    expect(statuses).toContain(429)
    expect((await other.post("sign-in/options")).status).toBe(200)

    const from = { "x-forwarded-for": "198.51.100.7" }
    const replies: Array<{ _tag?: string }> = []
    for (let i = 0; i < 41; i++) replies.push(await enroll(newWorker(node, newModel()), null, from))
    expect(replies[0]).toEqual({ status: "refused", reason: "bad-token" })
    expect(replies).toContainEqual(expect.objectContaining({ _tag: "RateLimited" }))
  })

  it("serves the build, and nothing beside it, under a strict policy", async () => {
    const page = await fetch(`${base}/`)
    expect(await page.text()).toContain("<title>console")
    const policy = page.headers.get("content-security-policy") ?? ""
    expect(policy).toContain("default-src 'none'")
    expect(policy).toContain("frame-ancestors 'none'")
    expect(policy).not.toContain("unsafe")
    expect((await fetch(`${base}/app.js`)).headers.get("content-type")).toContain("javascript")
    for (const path of ["/..%2fsecret.txt", "/%2e%2e/secret.txt", "/secret.txt"])
      expect(await (await fetch(base + path)).text(), path).not.toContain("outside")
    for (const path of ["/.env", "/%2eenv", "/.git/config", "/%2Egit%2fconfig", "/x/../.env"]) {
      const hidden = await fetch(base + path, { headers: { accept: "text/html" } })
      expect(hidden.status, path).toBe(404)
      expect(await hidden.text(), path).toBe("")
    }
    const api = await fetch(`${base}/v1/console/session`)
    expect(api.headers.get("cache-control")).toBe("no-store")
  })
})

describe("settings (SPEC §5.2)", () => {
  const https = { ORIGIN: "https://node.example", TRUSTED_PROXY: "none" }
  const refusal = (over: Env) =>
    execCli({ ...env, ...https, ...over }, "serve").then(
      () => "it stopped by itself",
      (e: { stderr: string }) => e.stderr,
    )
  const starts = async (over: Env) => {
    const started = await serve({ ...env, ...https, ...over })
    started.server.kill("SIGTERM")
  }

  it("behind https, starts only when told of its proxy, and says why", async () => {
    for (const TRUSTED_PROXY of [undefined, "proxy.example", "127.0.0.1:80", "yes"]) {
      const why = await refusal({ TRUSTED_PROXY })
      expect(why, TRUSTED_PROXY).toContain("shares one rate limit")
      expect(why, TRUSTED_PROXY).toContain("TRUSTED_PROXY must be")
    }
    for (const TRUSTED_PROXY of ["none", "10.0.0.2", "::1"]) await starts({ TRUSTED_PROXY })
  })

  it("sends workers only to https, localhost, or where ALLOW_HTTP=1 allows", async () => {
    const http = { PUBLIC_URL: "http://10.0.0.5:8080" }
    expect(await refusal(http)).toContain("PUBLIC_URL must be https")
    expect(await refusal({ ...http, ALLOW_HTTP: "yes" })).toContain("PUBLIC_URL must be https")
    for (const S3_PUBLIC_ENDPOINT of ["http://s3.example", "http://localhost.example", "ftp://s3"])
      expect(await refusal({ S3_PUBLIC_ENDPOINT })).toContain("S3_PUBLIC_ENDPOINT must be https")
    // Without it, workers are sent to S3_ENDPOINT.
    expect(await refusal({ S3_ENDPOINT: "http://minio:9000" })).toContain(
      "S3_PUBLIC_ENDPOINT must be https",
    )
    await starts({ PUBLIC_URL: undefined, S3_PUBLIC_ENDPOINT: "http://localhost:9000" })
    await starts({ ...http, S3_PUBLIC_ENDPOINT: "http://s3.example", ALLOW_HTTP: "1" })
  })
})

describe("account recovery (SPEC §4.3)", () => {
  const recover = (handle: string) =>
    runCli<Invite>({ ...env, ORIGIN: origin() }, "invite", "--for", handle)

  it("a reset shuts out the old passkey, and an invite lets a new one in", async () => {
    const lost = await user("loser", "owner")
    const bystander = await user("unaffected")
    const worker = await paired(lost)
    const [unspent, open] = [await tokenOf(lost), await begin(lost)]
    const accomplice = (await lost.post("invites")).body.invite
    await signUp(browser(), accomplice, "accomplice")
    const revoked = await paired(lost)
    await cli("revoke", revoked.workerId)
    const { invite } = (await lost.post("invites")).body
    const older = await recover("loser")
    const lasts = Date.parse(older.expiresAt) - Date.now()
    expect(lasts).toBeGreaterThan(50 * 60_000)
    expect(lasts).toBeLessThanOrEqual(60 * 60_000)

    const { removed, machines, invited } = await cli<{
      removed: object
      machines: ReadonlyArray<object>
      invited: ReadonlyArray<object>
    }>("account", "reset", "loser")
    const time = expect.stringMatching(/^\d{4}-.*Z$/)
    expect(machines).toEqual([
      { workerId: worker.workerId, hardwareClass: "test-cpu", enrolledAt: time, lastSeenAt: null },
    ])
    expect(invited).toEqual([{ handle: "accomplice", joinedAt: time }])
    expect(removed).toEqual({
      passkeys: 1,
      sessions: 1,
      enrollmentTokens: 1,
      pendingMachines: 1,
      invites: 2,
    })
    expect((await lost.get("session")).status).toBe(401)
    const { options } = (await lost.post("sign-in/options")).body
    const response = lost.passkey.get(options)
    expect((await lost.post("sign-in", { response })).body).toMatchObject({
      reason: "unknown-passkey",
    })
    expect(await enroll(newWorker(node, newModel()), unspent)).toMatchObject({
      reason: "bad-token",
    })
    expect(await statusOf(open.worker)).toMatchObject({ reason: "discarded" })
    for (const token of [invite, older.token])
      expect((await signUp(browser(), token, "loser")).reply.status).toBe(403)
    expect((await poll(worker)).body).toEqual({ assignment: null })
    expect((await bystander.get("session")).status).toBe(200)

    const { token, role } = await recover("loser")
    expect(role).toBe("owner")
    const fresh = browser()
    expect((await signUp(fresh, token, "someone-else")).reply.body).toMatchObject({
      reason: "other-handle",
    })
    const { reply, passkey } = await signUp(fresh, token, "loser")
    expect(reply).toMatchObject({ status: 200, body: { handle: "loser", role: "owner" } })
    expect((await fresh.get("workers")).body).toContainEqual(
      expect.objectContaining({ workerId: worker.workerId, operatorHandle: "loser" }),
    )
    expect((await signUp(browser(), token, "loser")).reply.status).toBe(403)
    // A second passkey beside the first, which the browser is told about.
    const more = await fresh.post("sign-up/options", {
      invite: (await recover("loser")).token,
      handle: "loser",
    })
    expect(more.body.options.excludeCredentials).toMatchObject([
      { id: passkey.create(more.body.options).id },
    ])
    const admitted = await query(
      `SELECT 1 FROM log_entries WHERE entry->'payload' = '{"handle":"loser"}'`,
    )
    expect(admitted).toHaveLength(1)
  })

  it("lets in an operator who was made by enrolling a machine by hand", async () => {
    const worker = newWorker(node, newModel())
    await cli("enroll", file(worker.enrollmentRequest(iso())), "--operator", "by-hand")
    expect((await signUp(browser(), await invited(), "by-hand")).reply.body).toMatchObject({
      reason: "handle-taken",
    })
    const b = browser()
    const { reply } = await signUp(b, (await recover("by-hand")).token, "by-hand")
    expect(reply.body).toEqual({ handle: "by-hand", role: "operator" })
    expect((await b.get("workers")).body).toMatchObject([{ workerId: worker.workerId }])
  })

  it("needs an account that exists, and one kind of invite", async () => {
    await expect(cli("account", "reset", "nobody")).rejects.toThrow()
    await expect(recover("nobody")).rejects.toThrow()
    const at = { ...env, ORIGIN: origin() }
    await expect(runCli(at, "invite")).rejects.toThrow()
    await expect(runCli(at, "invite", "--role", "owner", "--for", "unaffected")).rejects.toThrow()
  })
})

describe("pairing (SPEC §4.3)", () => {
  it("a token, six words and a passkey make a worker", async () => {
    const u = await user("pairer")
    const { command } = (await u.post("enrollment-tokens")).body
    // The release key is the owner's, from the node's settings: there is no release here to name one.
    expect(command).toMatch(
      new RegExp(
        `^schwartz-worker enroll --coordinator=https://coordinator.example:8080 --coordinator-key=${publicKey} --token=[\\w-]{22} --release-key=${releaseKey}$`,
      ),
    )
    const worker = newWorker(node, newModel())
    const words = fingerprintWordsOf(worker.pair.keyId)
    expect((await send(worker, "enrollment", {})).body).toMatchObject({ reason: "unknown-key" })
    const token = /--token=(\S+)/.exec(command)?.[1] ?? ""
    const from = { "x-forwarded-for": "10.1.1.1, 198.51.100.20" }
    expect(await enroll(worker, token, from)).toMatchObject({
      status: "pending",
      fingerprintWords: words,
    })
    expect(await statusOf(worker)).toMatchObject({ status: "pending" })
    const [machine] = await pendingOf(u)
    expect(machine).toMatchObject({
      fingerprintWords: words,
      platform: "linux",
      hardwareProfile: { chip: "Test CPU" },
      attestationTier: "none",
      address: "198.51.100.20",
    })
    expect((await poll(worker)).body).toMatchObject({ reason: "unknown-key" })

    expect((await approve(u, `enrollments/${machine.enrollmentId}/confirm`)).status).toBe(204)
    const { status, record } = await statusOf(worker)
    expect(status).toBe("enrolled")
    expect(record).toMatchObject({ operatorHandle: "pairer", fingerprintWords: words })
    expect(verifyObject(publicKey, record)).toBe(true)
    const [kept] = await query(
      `SELECT assertion FROM enrollments WHERE id = '${machine.enrollmentId}'`,
    )
    expect(record.operatorApproval).toBe(digestOf(kept?.["assertion"]))
    expect(await pendingOf(u)).toEqual([])
    expect((await poll(worker)).body).toEqual({ assignment: null })
    const [seen] = (await u.get("workers")).body
    expect(Date.now() - Date.parse(seen.lastSeenAt)).toBeLessThan(10_000)
  })

  it("believes a forwarded address only from the proxy it was told of", async () => {
    const u = await user("no-proxy")
    const direct = await serve({ ...env, TRUSTED_PROXY: undefined })
    try {
      const elsewhere = client(() => ({ base: direct.base, node }))
      const worker = newWorker(node, newModel())
      const request = worker.enrollmentRequest(iso(), await tokenOf(u))
      await elsewhere.post("enroll", request, undefined, { "x-forwarded-for": "198.51.100.9" })
      expect(await pendingOf(u)).toMatchObject([{ address: "127.0.0.1" }])
    } finally {
      direct.server.kill("SIGTERM")
    }
  })

  it("a second request with a token voids the first, even from the same machine", async () => {
    const u = await user("twice")
    const [mine, thief] = [newWorker(node, newModel()), newWorker(node, newModel())]
    const token = await tokenOf(u)
    expect(await enroll(mine, token)).toMatchObject({ status: "pending" })
    const [{ enrollmentId }] = await pendingOf(u)
    const { options } = (await u.post(`enrollments/${enrollmentId}/confirm/options`)).body

    expect(await enroll(thief, token)).toEqual({ status: "refused", reason: "bad-token" })
    expect(await statusOf(mine)).toEqual({ status: "refused", reason: "token-reused" })
    // It stays in sight and says why, but nothing can be done with it.
    const ended = { endedAt: expect.any(String), endedReason: "token-reused" }
    expect(await pendingOf(u)).toMatchObject([{ enrollmentId, ...ended }])
    const response = u.passkey.get(options)
    for (const act of ["confirm", "confirm/options", "discard"])
      expect(
        await u.post(
          `enrollments/${enrollmentId}/${act}`,
          act === "confirm" ? { response } : undefined,
        ),
        act,
      ).toMatchObject({ status: 409, body: { _tag: "Conflict", reason: "token-reused" } })
    expect(await pendingOf(await user("onlooker", "owner"))).toEqual([])
    expect(await query(`SELECT 1 FROM workers WHERE id = '${mine.workerId}'`)).toEqual([])
  })

  it("a token is spent by its first request, good or bad, and lapses", async () => {
    const u = await user("spender")
    const worker = newWorker(node, newModel())
    const token = await tokenOf(u)
    const forged = { ...worker.enrollmentRequest(iso(), token), hardwareClass: "changed" }
    expect((await post("enroll", forged)).body).toMatchObject({ reason: "bad-signature" })
    expect(await enroll(worker, token)).toMatchObject({ reason: "bad-token" })

    const late = await tokenOf(u)
    await query("UPDATE enrollment_tokens SET expires_at = now() WHERE used_at IS NULL")
    expect(await enroll(worker, late)).toMatchObject({ reason: "bad-token" })
    expect(await pendingOf(u)).toEqual([])
  })

  it("a discarded machine and one nobody confirmed in time are told so", async () => {
    const u = await user("discarder")
    const first = await begin(u)
    expect((await u.post(`${first.path}/discard`)).status).toBe(204)
    expect(await statusOf(first.worker)).toEqual({ status: "refused", reason: "discarded" })
    const second = await begin(u)
    await query("UPDATE enrollments SET expires_at = now() WHERE state = 'pending'")
    expect(await statusOf(second.worker)).toEqual({ status: "refused", reason: "expired" })
    expect((await u.post(`${second.path}/confirm/options`)).body).toMatchObject({
      reason: "expired",
    })
    const third = await begin(u)
    const listed = await pendingOf(u)
    expect(listed).toMatchObject([
      { endedReason: "discarded" },
      { endedReason: "expired" },
      { endedReason: null, endedAt: null },
    ])
    expect(listed[1].endedAt).toBe(listed[1].expiresAt)

    // Ten minutes later, the ended ones are gone.
    await query(`UPDATE enrollments SET ended_at = ended_at - interval '10 minutes'`)
    await query(
      `UPDATE enrollments SET expires_at = expires_at - interval '10 minutes'
        WHERE machine_key_id = '${second.worker.pair.keyId}'`,
    )
    expect(await pendingOf(u)).toMatchObject([{ endedReason: null }])
    expect((await approve(u, `${third.path}/confirm`)).status).toBe(204)
    expect(await pendingOf(u)).toEqual([])
    expect((await u.post(`${third.path}/discard`)).body).toMatchObject({
      reason: "already-enrolled",
    })
  })

  it("nobody sees, confirms or discards another operator's machine, the owner included", async () => {
    const [victim, rival, boss] = [
      await user("victim"),
      await user("rival"),
      await user("boss", "owner"),
    ]
    const { worker, path } = await begin(victim)
    const { options } = (await victim.post(`${path}/confirm/options`)).body
    for (const other of [rival, boss]) {
      expect(await pendingOf(other)).toEqual([])
      expect((await other.post(`${path}/confirm/options`)).status).toBe(404)
      expect((await other.post(`${path}/discard`)).status).toBe(404)
      const response = other.passkey.get(options)
      expect((await other.post(`${path}/confirm`, { response })).status).toBe(404)
      // Nor can their passkey answer in the victim's session.
      expect((await approve(victim, `${path}/confirm`, other.passkey)).body).toMatchObject({
        reason: "unknown-passkey",
      })
    }
    expect(await statusOf(worker)).toMatchObject({ status: "pending" })
  })

  it("an assertion approves one thing, once, within five minutes", async () => {
    const u = await user("assertive")
    const [a, b] = [await begin(u), await begin(u)]
    const answerTo = async (path: string) =>
      u.passkey.get((await u.post(`${path}/options`)).body.options)
    const refusedAs = async (path: string, response: object, reason: string) =>
      expect((await u.post(path, { response })).body, reason).toMatchObject({ reason })

    // For another machine, from a sign-in, too old, and used before.
    await refusedAs(`${b.path}/confirm`, await answerTo(`${a.path}/confirm`), "bad-challenge")
    await refusedAs(`${a.path}/confirm`, await answerTo("sign-in"), "bad-challenge")
    const stale = await answerTo(`${a.path}/confirm`)
    await query("UPDATE challenges SET expires_at = now()")
    await refusedAs(`${a.path}/confirm`, stale, "bad-challenge")
    const good = await answerTo(`${a.path}/confirm`)
    expect((await u.post(`${a.path}/confirm`, { response: good })).status).toBe(204)
    await refusedAs(`${b.path}/confirm`, good, "bad-challenge")
    // The challenge is right, but what was signed is not.
    const forged = await answerTo(`${b.path}/confirm`)
    const { signature } = (await answerTo(`${b.path}/confirm`)).response
    const response = { ...forged, response: { ...forged.response, signature } }
    await refusedAs(`${b.path}/confirm`, response, "not-verified")
    expect(await statusOf(b.worker)).toMatchObject({ status: "pending" })
  })
})

describe("workers and work", () => {
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const listen = async (u: User) => {
    const response = await u.request("GET", "events")
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    const reader = response.body?.getReader()
    if (reader === undefined) throw new Error("no body")
    const views: Array<string> = []
    const finished = (async () => {
      const decoder = new TextDecoder()
      let text = ""
      for (let part = await reader.read(); !part.done; part = await reader.read()) {
        text += decoder.decode(part.value, { stream: true })
        views.splice(
          0,
          Infinity,
          ...Array.from(text.matchAll(/"view":"(\w+)"/g), (m) => m[1] ?? ""),
        )
      }
    })()
    let known = 0
    /**
     * The views named since the last call. Waits until they include the `expected` ones, and then a
     * little longer for any that should not have come.
     */
    const news = async (...expected: ReadonlyArray<string>) => {
      const fresh = () => new Set(views.slice(known))
      for (const end = Date.now() + 30_000; Date.now() < end; await pause(50))
        if (expected.every((view) => fresh().has(view))) break
      await pause(900)
      const named = [...fresh()].sort()
      known = views.length
      return named
    }
    return { news, finished }
  }

  it("drains, resumes, shows and revokes, and tells an operator nothing it must not", async () => {
    const [ann, bob, owner] = [
      await user("ann"),
      await user("bob"),
      await user("overseer", "owner"),
    ]
    const model = newModel()
    await cli("model", "add", file(model))
    const worker = await paired(ann, model)
    const theirs = await paired(bob)
    await query("UPDATE workers SET supplier_account = 'supplier-of-ann'")
    const reference = "reference-of-the-owner"
    const add = (requesterReference: string) =>
      cli("job", "add", file(jobFor(model, { purpose: "canary", requesterReference })))
    await add(reference)
    await add(`${reference}-2`)

    // Drained while it holds a ticket, it keeps that one and gets no other.
    const held = (await poll(worker)).body.assignment.ticket
    expect((await bob.post(`workers/${worker.workerId}/drain`)).status).toBe(404)
    expect((await ann.post(`workers/${worker.workerId}/drain`)).status).toBe(204)
    const [mine, ...rest] = (await ann.get("workers")).body
    expect(rest).toEqual([])
    expect(mine).toMatchObject({
      workerId: worker.workerId,
      drainedAt: expect.any(String),
      drainedBy: "ann",
      advertisement: { models: [{ name: model.name }] },
      currentTicket: { ticketId: held.ticketId, model: { name: model.name }, executions: 4 },
    })
    expect((await poll(worker)).body.assignment.ticket.ticketId).toBe(held.ticketId)
    const submit = async (ticket: typeof held, corrupt: boolean) => {
      const body = run(ticket, model, iso())
      const { bytes, digest } = encodeResult(body)
      const fields = { ticketDigest: digestOf(ticket), resultDigest: digest, size: bytes.length }
      const { url } = (await send(worker, "upload", fields)).body
      const sent = Buffer.from(bytes)
      if (corrupt) sent[10] = 0
      expect((await fetch(url, { method: "PUT", body: sent })).status).toBe(200)
      return (await send(worker, "finalize", { envelope: worker.envelope(ticket, body) })).body
    }
    expect(await submit(held, false)).toMatchObject({ verdict: "accepted" })
    expect((await poll(worker)).body).toEqual({ assignment: null })
    expect((await ann.post(`workers/${worker.workerId}/resume`)).status).toBe(204)
    const next = (await poll(worker)).body.assignment.ticket
    expect(await submit(next, true)).toMatchObject({ verdict: "rejected" })

    const shown = (await ann.get("tickets")).body
    expect(shown).toMatchObject([
      {
        ticketId: next.ticketId,
        hardwareClass: "test-cpu",
        receipt: { verdict: "rejected", failedCheck: "body", reason: null },
      },
      { ticketId: held.ticketId, receipt: { verdict: "accepted", failedCheck: null } },
    ])
    expect((await ann.get("workers")).body[0].last30Days).toEqual({
      accepted: 1,
      rejected: 1,
      expired: 0,
    })
    expect((await bob.get("tickets")).body).toEqual([])
    expect((await bob.get("workers")).body).toMatchObject([{ workerId: theirs.workerId }])

    // The owner sees all of it.
    const [seen] = (await owner.get("tickets")).body
    expect(seen).toMatchObject({ operatorHandle: "ann", receipt: { reason: expect.any(String) } })
    expect((await owner.get("jobs")).body).toContainEqual(
      expect.objectContaining({ requesterReference: reference, purpose: "canary", executions: 4 }),
    )
    const spent = (await owner.get("usage")).body
    expect(spent).toMatchObject([
      { operatorHandle: "ann", outcome: "accepted", tickets: 1, executionsCompleted: 4 },
      { outcome: "rejected", tickets: 1, executionsRequested: 4, executionsCompleted: null },
    ])
    expect(spent[0].nodeCounts.outputTokens).toBeGreaterThan(0)
    expect(spent[0].nodeCounts.inputTokens).toBeNull()
    expect(spent[1].workerCounts.outputTokens).toBeNull()

    for (const path of ["jobs", "usage"])
      expect(await ann.get(path)).toMatchObject({ status: 403, body: { reason: "owner-only" } })
    expect((await ann.post("invites")).status).toBe(403)
    const [job] = (await owner.get("jobs")).body
    expect((await ann.post(`jobs/${job.jobId}/requeue`)).status).toBe(403)
    expect((await owner.post(`jobs/${job.jobId}/requeue`)).body).toMatchObject({
      reason: "job-not-abandoned",
    })

    // Without the pairing words: they are random, and "canary" is one they can draw.
    const everything = [...ann.seen, ...bob.seen]
      .join("\n")
      .replace(/"fingerprintWords":\[[^\]]*\]/g, "")
    for (const secret of [
      "purpose",
      "canary",
      reference,
      "scorer",
      "expected",
      "tangerine",
      "supplier",
      "Counts",
      "requester",
      "recordId",
    ])
      expect(everything, secret).not.toContain(secret)

    // Revocation: with a passkey, one's own; any for the owner.
    const revoke = (id: string) => `workers/${id}/revoke`
    expect((await ann.post(`${revoke(theirs.workerId)}/options`)).status).toBe(404)
    expect((await approve(ann, revoke(worker.workerId), bob.passkey)).status).toBe(400)
    expect((await approve(ann, revoke(worker.workerId))).status).toBe(204)
    expect((await approve(owner, revoke(theirs.workerId))).status).toBe(204)
    for (const w of [worker, theirs])
      expect((await poll(w)).body).toMatchObject({ reason: "revoked-key" })
    expect((await ann.post(`workers/${worker.workerId}/resume`)).body).toMatchObject({
      reason: "worker-revoked",
    })
  })

  it("shows a pause after failures, tells the worker, and ends it on resume (SPEC §4.6)", async () => {
    const [ann, owner] = [await user("mechanic"), await user("foreman", "owner")]
    const model = newModel()
    await cli("model", "add", file(model))
    const worker = await paired(ann, model)
    for (let i = 0; i < 4; i++) await cli("job", "add", file(jobFor(model)))
    const paused = async () => (await send(worker, "pause", {})).body
    for (let i = 0; i < 3; i++) {
      expect(await paused()).toEqual({ pauses: [] })
      const { ticket } = (await poll(worker)).body.assignment
      await send(worker, "release", { ticketDigest: digestOf(ticket), reason: "no memory" })
    }
    expect((await poll(worker)).body).toEqual({ assignment: null })
    const { pauses } = await paused()
    expect(pauses).toEqual([
      {
        model: { digest: digestOf(model), name: model.name },
        failures: 3,
        until: expect.any(String),
      },
    ])
    for (const u of [ann, owner])
      expect((await u.get("workers")).body).toContainEqual(
        expect.objectContaining({ workerId: worker.workerId, drainedAt: null, pauses }),
      )
    expect((await ann.post(`workers/${worker.workerId}/resume`)).status).toBe(204)
    expect(await paused()).toEqual({ pauses: [] })
    expect((await ann.get("workers")).body[0].pauses).toEqual([])
    expect((await poll(worker)).body.assignment).not.toBeNull()
  })

  it("only the owner undoes the owner's drain", async () => {
    const [op, owner] = [await user("driver"), await user("dispatcher", "owner")]
    const { workerId } = await paired(op)
    const drainedBy = async () => (await op.get("workers")).body[0].drainedBy
    const act = async (u: User, verb: string) =>
      (await u.post(`workers/${workerId}/${verb}`)).status
    expect(await drainedBy()).toBeNull()
    expect(await act(op, "drain")).toBe(204)
    expect(await drainedBy()).toBe("driver")
    // The owner's drain takes over the operator's, and the operator cannot take it back.
    expect(await act(owner, "drain")).toBe(204)
    expect(await act(op, "drain")).toBe(204)
    expect(await drainedBy()).toBe("dispatcher")
    expect(await op.post(`workers/${workerId}/resume`)).toMatchObject({
      status: 403,
      body: { reason: "owner-only" },
    })
    expect(await drainedBy()).toBe("dispatcher")
    expect(await act(owner, "resume")).toBe(204)
    expect(await drainedBy()).toBeNull()
    expect(await act(op, "drain")).toBe(204)
    expect(await act(owner, "resume")).toBe(204)
    expect(await drainedBy()).toBeNull()
  })

  it("the owner invites operators and requeues a job that ran out of attempts", async () => {
    const owner = await user("inviter", "owner")
    const { invite } = (await owner.post("invites")).body
    expect((await signUp(browser(), invite, "guest")).reply.body).toMatchObject({
      role: "operator",
    })
    const model = newModel()
    await cli("model", "add", file(model))
    const { jobId } = await cli<{ jobId: string }>("job", "add", file(jobFor(model)))
    await query(`UPDATE jobs SET state = 'abandoned', attempts = 5 WHERE id = '${jobId}'`)
    expect((await owner.post(`jobs/${jobId}/requeue`)).status).toBe(204)
    const jobs = (await owner.get("jobs")).body
    const reason = "no worker holds this model"
    expect(jobs).toContainEqual(expect.objectContaining({ jobId, state: "queued", reason }))
  })

  it("streams which view changed, to whom it concerns, until the session ends", async () => {
    const [u, other] = [await user("listener"), await user("bystander")]
    const [mine, quiet] = [await listen(u), await listen(other)]
    // First every view this session has.
    expect(await mine.news("enrollments", "tickets", "workers")).toEqual([
      "enrollments",
      "tickets",
      "workers",
    ])
    await quiet.news("tickets")
    const worker = await paired(u)
    expect(await mine.news("enrollments", "workers")).toEqual(["enrollments", "workers"])
    // The command line is another process.
    await cli("revoke", worker.workerId)
    expect(await mine.news("workers")).toEqual(["workers"])
    expect(await quiet.news()).toEqual([])

    // Its own cookie, after signing out, opens nothing; and the stream ends at the next change.
    await other.post("sign-out")
    await cli(
      "enroll",
      file(newWorker(node, newModel()).enrollmentRequest(iso())),
      "--operator",
      "bystander",
    )
    await quiet.finished
  })

  it("keeps ten streams per session, closing the oldest", async () => {
    const [u, other] = [await user("many-tabs"), await user("one-tab")]
    const streams: Array<Awaited<ReturnType<typeof listen>>> = []
    for (let i = 0; i < 12; i++) streams.push(await listen(u))
    const others = await listen(other)
    const [first, second, ...kept] = streams
    await first?.finished
    await second?.finished
    await Promise.all([...kept, others].map((s) => s.news("tickets")))
    await enroll(newWorker(node, newModel()), await tokenOf(u))
    for (const news of await Promise.all(kept.map((s) => s.news("enrollments"))))
      expect(news).toEqual(["enrollments"])
    expect(await others.news()).toEqual([])
  })
})
