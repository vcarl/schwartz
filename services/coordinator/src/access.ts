/** Who may use the console: invites, accounts, sessions, and what every request must show. */
import { randomUUID } from "node:crypto"
import { isIP } from "node:net"
import {
  CeremonyFailed,
  Conflict,
  CurrentOperator,
  Forbidden,
  InviteRefused,
  RateLimited,
  SameOrigin,
  SignedIn,
  Unauthorized,
} from "@schwartz/contracts/console"
import { InviteRow, OperatorRow } from "@schwartz/db-schema"
import { ByteSize, Context, Effect, Layer, Option, Redacted } from "effect"
import { HttpIncomingMessage, HttpServerRequest } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { SqlClient } from "effect/sql"
import { appendLog } from "./log.ts"
import { iso, now, Site } from "./node.ts"
import { rowsOf } from "./sql.ts"
import { newToken, shaOf } from "./token.ts"
import {
  passkeyOptions,
  registrationOptions,
  verifyAssertion,
  verifyRegistration,
} from "./webauthn.ts"

const SESSION_MS = 7 * 24 * 3600 * 1_000
const BODY_BYTES = 64 * 1024
const REQUESTS = 20
const WINDOW_MS = 60_000

const plain = (address: string) => address.trim().replace(/^::ffff:/, "")

/**
 * The address a request came from: the connection's, or what the proxy at `TRUSTED_PROXY` added to
 * `X-Forwarded-For`, which is its last entry. A client can write that header too, so nobody else's
 * counts.
 */
export const remoteAddress = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest
  const { trustedProxy } = yield* Site
  const peer = plain(Option.getOrElse(request.remoteAddress, () => "unknown"))
  const forwarded = plain(request.headers["x-forwarded-for"]?.split(",").at(-1) ?? "")
  return peer === trustedProxy && isIP(forwarded) !== 0 ? forwarded : peer
})

/**
 * Up to 20 requests a minute from one address, counted apart for each kind.
 * ponytail: in memory and per whole IPv6 address; count by /64 in Postgres if the node is ever public
 * or runs as several processes.
 */
export class RateLimit extends Context.Service<
  RateLimit,
  (
    kind: "sign-up" | "sign-in" | "enroll",
  ) => Effect.Effect<void, RateLimited, HttpServerRequest.HttpServerRequest | Site>
>()("@schwartz/coordinator/RateLimit") {
  static readonly layer = Layer.sync(RateLimit, () => {
    let counts = new Map<string, number>()
    let window = 0
    return Effect.fnUntraced(function* (kind) {
      const current = Math.floor((yield* now) / WINDOW_MS)
      if (current !== window) {
        window = current
        counts = new Map()
      }
      const who = `${kind} ${yield* remoteAddress}`
      const count = (counts.get(who) ?? 0) + 1
      counts.set(who, count)
      if (count > REQUESTS) return yield* new RateLimited()
    })
  })
}

/** Also bounds the body: no console request comes near the worker API's limit. */
const SameOriginLive = Layer.effect(
  SameOrigin,
  Effect.map(Site, ({ origin }) =>
    SameOrigin.of(
      Effect.fnUntraced(function* (handler) {
        const { method, headers } = yield* HttpServerRequest.HttpServerRequest
        if (method !== "GET" && method !== "HEAD" && headers["origin"] !== origin.origin)
          return yield* new Forbidden({ reason: "bad-origin" })
        return yield* Effect.provideService(
          handler,
          HttpIncomingMessage.MaxBodySize,
          ByteSize.bytes(BODY_BYTES),
        )
      }),
    ),
  ),
)

const operatorOfSession = Effect.fnUntraced(function* (token: string) {
  const sql = yield* SqlClient.SqlClient
  const [operator] = yield* rowsOf(OperatorRow)(
    sql`SELECT o.* FROM sessions s JOIN operators o ON o.id = s.operator_id
      WHERE s.token_sha = ${shaOf(token)} AND s.expires_at > ${iso(yield* now)}`,
  )
  return operator
})

const sessionToken = Effect.map(
  HttpServerRequest.HttpServerRequest,
  ({ cookies }) => cookies[SignedIn.security.session.key] ?? "",
)

/** For a stream that outlives its request: whether the session that opened it still stands. */
export const sessionIsLive = Effect.map(sessionToken, (token) =>
  Effect.map(operatorOfSession(token), (operator) => operator !== undefined),
)

const SignedInLive = Layer.effect(
  SignedIn,
  Effect.map(Effect.context<SqlClient.SqlClient>(), (context) =>
    SignedIn.of({
      session: Effect.fnUntraced(function* (handler, { credential }) {
        const operator = yield* operatorOfSession(Redacted.value(credential)).pipe(
          Effect.provide(context),
          Effect.orDie,
        )
        if (operator === undefined) return yield* new Unauthorized()
        const { id: operatorId, handle, role } = operator
        return yield* Effect.provideService(handler, CurrentOperator, { operatorId, handle, role })
      }),
    }),
  ),
)

export const layerAccess = Layer.merge(SameOriginLive, SignedInLive)

const setCookie = Effect.fnUntraced(function* (token: string, maxAge: number) {
  const { origin } = yield* Site
  yield* HttpApiBuilder.securitySetCookie(SignedIn.security.session, token, {
    httpOnly: true,
    sameSite: "strict",
    secure: origin.protocol === "https:",
    path: "/",
    maxAge,
  })
})

const startSession = Effect.fnUntraced(function* (operatorId: string) {
  const sql = yield* SqlClient.SqlClient
  const token = newToken()
  const at = yield* now
  yield* sql`DELETE FROM sessions WHERE expires_at <= ${iso(at)}`
  yield* sql`INSERT INTO sessions ${sql.insert({
    tokenSha: shaOf(token),
    operatorId,
    createdAt: iso(at),
    expiresAt: iso(at + SESSION_MS),
  })}`
  yield* setCookie(token, SESSION_MS)
})

export const signOut = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`DELETE FROM sessions WHERE token_sha = ${shaOf(yield* sessionToken)}`
  yield* setCookie("", 0)
})

/** Locks the invite when called inside a transaction, so that only one account comes of it. */
const openInvite = Effect.fnUntraced(function* (invite: string) {
  const sql = yield* SqlClient.SqlClient
  const [row] = yield* rowsOf(InviteRow)(
    sql`SELECT * FROM invites WHERE token_sha = ${shaOf(invite)} FOR UPDATE`,
  )
  if (row === undefined || row.usedBy !== null || row.expiresAt.getTime() <= (yield* now))
    return yield* new InviteRefused()
  return row
})

export const signUpOptions = Effect.fnUntraced(function* (invite: string, handle: string) {
  const sql = yield* SqlClient.SqlClient
  yield* openInvite(invite)
  const taken = yield* sql`SELECT 1 FROM operators WHERE handle = ${handle}`
  if (taken.length > 0) return yield* new Conflict({ reason: "handle-taken" })
  return yield* registrationOptions(handle)
})

/** One invite, one account, one passkey, and one public log entry, or none of them (SPEC §4.2). */
export const signUp = Effect.fnUntraced(function* (invite: string, response: unknown) {
  const sql = yield* SqlClient.SqlClient
  yield* openInvite(invite)
  const { handle, passkey } = yield* verifyRegistration(response)
  const operatorId = randomUUID()
  const role = yield* sql.withTransaction(
    Effect.gen(function* () {
      const { tokenSha, role } = yield* openInvite(invite)
      const at = iso(yield* now)
      const account = { id: operatorId, handle, role, admittedAt: at }
      const added = yield* sql`INSERT INTO operators ${sql.insert(account)}
        ON CONFLICT (handle) DO NOTHING RETURNING id`
      if (added.length === 0) return yield* new Conflict({ reason: "handle-taken" })
      const kept = yield* sql`INSERT INTO passkeys ${sql.insert({
        ...passkey,
        operatorId,
        createdAt: at,
      })} ON CONFLICT DO NOTHING RETURNING credential_id`
      if (kept.length === 0) return yield* new Conflict({ reason: "passkey-registered" })
      yield* sql`UPDATE invites SET used_by = ${operatorId} WHERE token_sha = ${tokenSha}`
      yield* appendLog({ type: "operator-admitted", payload: { handle } })
      return role
    }),
  )
  yield* startSession(operatorId)
  return { handle, role }
})

const signingIn = { purpose: "sign-in", operatorId: null, subject: null } as const

export const signInOptions = passkeyOptions(signingIn)

export const signIn = Effect.fnUntraced(function* (response: unknown) {
  const sql = yield* SqlClient.SqlClient
  const { operatorId } = yield* verifyAssertion(response, signingIn)
  const [operator] = yield* rowsOf(OperatorRow)(
    sql`SELECT * FROM operators WHERE id = ${operatorId}`,
  )
  if (operator === undefined) return yield* new CeremonyFailed({ reason: "unknown-passkey" })
  yield* startSession(operatorId)
  return { handle: operator.handle, role: operator.role }
})
