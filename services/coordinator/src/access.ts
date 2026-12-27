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
  type Role,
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
import { iso, now, plainAddress, Site } from "./node.ts"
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

/**
 * The address a request came from: the connection's, or what the proxy at `TRUSTED_PROXY` added to
 * `X-Forwarded-For`, which is its last entry. A client can write that header too, so nobody else's
 * counts.
 */
export const remoteAddress = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest
  const { trustedProxy } = yield* Site
  const peer = plainAddress(Option.getOrElse(request.remoteAddress, () => "unknown"))
  const forwarded = plainAddress(request.headers["x-forwarded-for"]?.split(",").at(-1) ?? "")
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
/** Names this request's session without being able to open it. */
export const sessionSha = Effect.map(sessionToken, shaOf)

/** Which of these sessions still stand, for streams that outlive the request that opened them. */
export const liveSessions = Effect.fnUntraced(function* (shas: ReadonlyArray<string>) {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* sql<{ tokenSha: string }>`SELECT token_sha FROM sessions
    WHERE token_sha IN ${sql.in(shas)} AND expires_at > ${iso(yield* now)}`
  return new Set(rows.map((r) => r.tokenSha))
})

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
  yield* sql`DELETE FROM sessions WHERE token_sha = ${yield* sessionSha}`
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

/** The account an invite adds a passkey to; undefined when it makes a new one (SPEC §4.3). */
const accountFor = Effect.fnUntraced(function* (invite: InviteRow, handle: string) {
  if (invite.forOperator === null) return undefined
  const sql = yield* SqlClient.SqlClient
  const [account] = yield* rowsOf(OperatorRow)(
    sql`SELECT * FROM operators WHERE id = ${invite.forOperator}`,
  )
  if (account?.handle !== handle) return yield* new Conflict({ reason: "other-handle" })
  return account
})

export const signUpOptions = Effect.fnUntraced(function* (token: string, handle: string) {
  const sql = yield* SqlClient.SqlClient
  const invite = yield* openInvite(token)
  if ((yield* accountFor(invite, handle)) === undefined) {
    const taken = yield* sql`SELECT 1 FROM operators WHERE handle = ${handle}`
    if (taken.length > 0) return yield* new Conflict({ reason: "handle-taken" })
  }
  return yield* registrationOptions(handle)
})

/** One public log entry for the account, or no account (SPEC §4.2). */
const newAccount = Effect.fnUntraced(function* (handle: string, role: Role) {
  const sql = yield* SqlClient.SqlClient
  const account = { id: randomUUID(), handle, role }
  const added = yield* sql`INSERT INTO operators ${sql.insert({
    ...account,
    admittedAt: iso(yield* now),
  })} ON CONFLICT (handle) DO NOTHING RETURNING id`
  if (added.length === 0) return yield* new Conflict({ reason: "handle-taken" })
  yield* appendLog({ type: "operator-admitted", payload: { handle } })
  return account
})

/** Spends the invite on one passkey, for a new account or the one it names, or does nothing. */
export const signUp = Effect.fnUntraced(function* (token: string, response: unknown) {
  const sql = yield* SqlClient.SqlClient
  yield* openInvite(token)
  const { handle, passkey } = yield* verifyRegistration(response)
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const invite = yield* openInvite(token)
      const { id, role } =
        (yield* accountFor(invite, handle)) ?? (yield* newAccount(handle, invite.role))
      const kept = yield* sql`INSERT INTO passkeys ${sql.insert({
        ...passkey,
        operatorId: id,
        createdAt: iso(yield* now),
      })} ON CONFLICT DO NOTHING RETURNING credential_id`
      if (kept.length === 0) return yield* new Conflict({ reason: "passkey-registered" })
      yield* sql`UPDATE invites SET used_by = ${id} WHERE token_sha = ${invite.tokenSha}`
      yield* startSession(id)
      return { handle, role }
    }),
  )
})

const signingIn = { purpose: "sign-in", operatorId: null, subject: null } as const

export const signInOptions = passkeyOptions(signingIn)

export const signIn = Effect.fnUntraced(function* (response: unknown) {
  const sql = yield* SqlClient.SqlClient
  const { credentialId } = yield* verifyAssertion(response, signingIn)
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      // Holds the passkey, so that a reset either finds this session or stops it here.
      const [operator] = yield* rowsOf(OperatorRow)(
        sql`SELECT o.* FROM passkeys p JOIN operators o ON o.id = p.operator_id
          WHERE p.credential_id = ${credentialId} FOR SHARE OF p`,
      )
      if (operator === undefined) return yield* new CeremonyFailed({ reason: "unknown-passkey" })
      yield* startSession(operator.id)
      return { handle: operator.handle, role: operator.role }
    }),
  )
})
