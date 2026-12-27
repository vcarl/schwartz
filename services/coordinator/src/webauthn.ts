/** Passkey ceremonies (SPEC §4.3), always with user verification. */
import { CeremonyFailed } from "@schwartz/contracts/console"
import { ChallengeRow, PasskeyRow } from "@schwartz/db-schema"
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server"
import { Effect, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { iso, now, Site } from "./node.ts"
import { rowsOf } from "./sql.ts"

const CHALLENGE_MS = 5 * 60_000

/** What an answer approves. Checked against the challenge's row, so it cannot approve another. */
type Approval = Pick<ChallengeRow, "purpose" | "operatorId" | "subject">

const Base64Url = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,65536}$/))
const CredentialId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,1400}$/))

/** What is read of an answer, and kept of one. Browsers send more, which is dropped. */
const Assertion = Schema.Struct({
  id: CredentialId,
  response: Schema.Struct({
    clientDataJSON: Base64Url,
    authenticatorData: Base64Url,
    signature: Base64Url,
  }),
})
export type Assertion = typeof Assertion.Type

const Registration = Schema.Struct({
  id: CredentialId,
  response: Schema.Struct({
    clientDataJSON: Base64Url,
    attestationObject: Base64Url,
    transports: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z-]{1,32}$/))).check(
        Schema.isMaxLength(16),
      ),
    ),
  }),
})

const ClientData = Schema.fromJsonString(Schema.Struct({ challenge: Schema.String }))

const failed = (reason: CeremonyFailed["reason"]) => new CeremonyFailed({ reason })

/** Runs the library's check. Why it failed is for our log: it helps only an attacker. */
const verified = <A>(check: () => Promise<A>) =>
  Effect.tryPromise({ try: check, catch: (cause) => cause }).pipe(
    Effect.tapError((cause) => Effect.logInfo("passkey refused", String(cause))),
    Effect.mapError(() => failed("not-verified")),
  )

const remember = Effect.fnUntraced(function* (challenge: string, approval: Approval) {
  const sql = yield* SqlClient.SqlClient
  const at = yield* now
  yield* sql`DELETE FROM challenges WHERE expires_at <= ${iso(at)}`
  yield* sql`INSERT INTO challenges ${sql.insert({
    challenge,
    ...approval,
    expiresAt: iso(at + CHALLENGE_MS),
  })}`
})

/** Deletes the challenge an answer names, whatever becomes of the answer, and returns its row. */
const consume = Effect.fnUntraced(function* (clientDataJSON: string) {
  const sql = yield* SqlClient.SqlClient
  const text = Buffer.from(clientDataJSON, "base64url").toString("utf8")
  const { challenge } = yield* Schema.decodeUnknownEffect(ClientData)(text).pipe(
    Effect.mapError(() => failed("not-verified")),
  )
  const [row] = yield* rowsOf(ChallengeRow)(
    // A NUL cannot be in a challenge of ours, and Postgres refuses to look for one.
    sql`DELETE FROM challenges WHERE challenge = ${challenge.replaceAll("\0", "")} RETURNING *`,
  )
  return row === undefined || row.expiresAt.getTime() <= (yield* now)
    ? yield* failed("bad-challenge")
    : row
})

/** The library leaves some fields undefined, which JSON has no word for. */
const json = (options: object): Schema.JsonObject => JSON.parse(JSON.stringify(options))

/** For the account under this handle, which may hold passkeys already. */
export const registrationOptions = Effect.fnUntraced(function* (handle: string) {
  const sql = yield* SqlClient.SqlClient
  const { origin } = yield* Site
  const held = yield* rowsOf(PasskeyRow)(
    sql`SELECT p.* FROM passkeys p JOIN operators o ON o.id = p.operator_id
      WHERE o.handle = ${handle}`,
  )
  const options = yield* Effect.promise(() =>
    generateRegistrationOptions({
      rpName: "schwartz",
      rpID: origin.hostname,
      userName: handle,
      attestationType: "none",
      excludeCredentials: held.map((p) => ({ id: p.credentialId })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    }),
  )
  yield* remember(options.challenge, { purpose: "sign-up", operatorId: null, subject: handle })
  return { options: json(options) }
})

/** The new passkey, and the handle its options were asked for. */
export const verifyRegistration = Effect.fnUntraced(function* (input: unknown) {
  const { origin } = yield* Site
  const { id, response } = yield* Schema.decodeUnknownEffect(Registration)(input).pipe(
    Effect.mapError(() => failed("not-verified")),
  )
  const { challenge, purpose, subject } = yield* consume(response.clientDataJSON)
  if (purpose !== "sign-up" || subject === null) return yield* failed("bad-challenge")
  const { transports = [], ...proof } = response
  const result = yield* verified(() =>
    verifyRegistrationResponse({
      response: { id, rawId: id, type: "public-key", clientExtensionResults: {}, response: proof },
      expectedChallenge: challenge,
      expectedOrigin: origin.origin,
      expectedRPID: origin.hostname,
      requireUserVerification: true,
    }),
  )
  if (!result.verified) return yield* failed("not-verified")
  const { publicKey, counter, id: credentialId } = result.registrationInfo.credential
  return { handle: subject, passkey: { credentialId, publicKey, counter, transports } }
})

export const passkeyOptions = Effect.fnUntraced(function* (approval: Approval) {
  const { origin } = yield* Site
  const options = yield* Effect.promise(() =>
    generateAuthenticationOptions({ rpID: origin.hostname, userVerification: "required" }),
  )
  yield* remember(options.challenge, approval)
  return { options: json(options) }
})

/**
 * Checks an answer to `passkeyOptions` for the same approval, and returns whose passkey gave it.
 * The assertion returned is what was verified, and enough to verify it again.
 */
export const verifyAssertion = Effect.fnUntraced(function* (input: unknown, approval: Approval) {
  const sql = yield* SqlClient.SqlClient
  const { origin } = yield* Site
  const assertion = yield* Schema.decodeUnknownEffect(Assertion)(input).pipe(
    Effect.mapError(() => failed("not-verified")),
  )
  const { id, response } = assertion
  const row = yield* consume(response.clientDataJSON)
  if (
    row.purpose !== approval.purpose ||
    row.operatorId !== approval.operatorId ||
    row.subject !== approval.subject
  )
    return yield* failed("bad-challenge")
  const [passkey] = yield* rowsOf(PasskeyRow)(
    sql`SELECT * FROM passkeys WHERE credential_id = ${id}`,
  )
  if (
    passkey === undefined ||
    (approval.operatorId !== null && passkey.operatorId !== approval.operatorId)
  )
    return yield* failed("unknown-passkey")
  const result = yield* verified(() =>
    verifyAuthenticationResponse({
      response: { id, rawId: id, type: "public-key", clientExtensionResults: {}, response },
      expectedChallenge: row.challenge,
      expectedOrigin: origin.origin,
      expectedRPID: origin.hostname,
      requireUserVerification: true,
      credential: {
        id,
        publicKey: new Uint8Array(passkey.publicKey),
        counter: Number(passkey.counter),
      },
    }),
  )
  if (!result.verified) return yield* failed("not-verified")
  yield* sql`UPDATE passkeys SET counter = ${result.authenticationInfo.newCounter}
    WHERE credential_id = ${id}`
  return { operatorId: passkey.operatorId, credentialId: id, assertion }
})
