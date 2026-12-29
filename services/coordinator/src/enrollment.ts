/** Pairing a machine with its operator (SPEC §4.3). */
import { randomUUID } from "node:crypto"
import {
  digestOf,
  type EnrollmentRecord,
  type EnrollmentRequest,
  type EnrollmentStatus,
  type EnrollmentStatusRequest,
  enrollArguments,
  fingerprintWordsOf,
  MAX_CLOCK_SKEW_MS,
  RequestRefused,
  signObject,
  verifyObject,
  workerIdOf,
} from "@schwartz/contracts"
import {
  Conflict,
  type EnrollmentEnd,
  NotFound,
  type PendingEnrollment,
} from "@schwartz/contracts/console"
import { EnrollmentRow, EnrollmentTokenRow, type OperatorRow, WorkerRow } from "@schwartz/db-schema"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { appendLog } from "./log.ts"
import { CoordinatorKey, iso, now, Site } from "./node.ts"
import { rowsOf } from "./sql.ts"
import { newToken, shaOf } from "./token.ts"
import { Updates } from "./updates.ts"
import { type Assertion, passkeyOptions, verifyAssertion } from "./webauthn.ts"

/** How long a token may be used, and then how long the operator has to confirm. */
const PAIRING_MS = 10 * 60_000

type Machine = EnrollmentRow["machine"]

/** A request without its token, which is stored nowhere, and without what was signed around it. */
export const machineOf = ({
  kind: _kind,
  node: _node,
  token: _token,
  signedAt: _signedAt,
  signature: _signature,
  ...machine
}: EnrollmentRequest): Machine => machine

/**
 * Makes a worker of a machine, and logs it. Null if its key already is one. Call it inside a
 * transaction. `approval` is null when the owner enrolls by hand.
 */
export const admitWorker = Effect.fnUntraced(function* (
  machine: Machine,
  operator: Pick<OperatorRow, "id" | "handle">,
  approval: Assertion | null,
) {
  const sql = yield* SqlClient.SqlClient
  const key = yield* CoordinatorKey
  const record: EnrollmentRecord = signObject(key, {
    kind: "enrollment",
    workerId: workerIdOf(machine.machineKeyId),
    operatorHandle: operator.handle,
    ...machine,
    attestation: { tier: "none" },
    fingerprintWords: fingerprintWordsOf(machine.machineKeyId),
    calibration: null,
    operatorApproval: approval === null ? null : digestOf(approval),
    enrolledAt: iso(yield* now),
    coordinatorKeyId: key.keyId,
  })
  const added = yield* sql`INSERT INTO workers ${sql.insert({
    id: record.workerId,
    operatorId: operator.id,
    machineKeyId: record.machineKeyId,
    supplierAccount: operator.handle,
    enrollment: JSON.stringify(record),
  })} ON CONFLICT DO NOTHING RETURNING id`
  if (added.length === 0) return null
  yield* appendLog({ type: "worker-enrolled", payload: record })
  return record
})

/** The command to run on the machine, with a new token in it. */
export const createEnrollmentToken = Effect.fnUntraced(function* (operatorId: string) {
  const sql = yield* SqlClient.SqlClient
  const { publicKey } = yield* CoordinatorKey
  const { publicUrl } = yield* Site
  const token = newToken()
  const at = yield* now
  const expiresAt = iso(at + PAIRING_MS)
  yield* sql`INSERT INTO enrollment_tokens ${sql.insert({
    tokenSha: shaOf(token),
    operatorId,
    createdAt: iso(at),
    expiresAt,
  })}`
  const pairing = {
    coordinatorUrl: publicUrl.origin,
    coordinatorPublicKey: publicKey,
    token,
    releaseKey: (yield* (yield* Updates).current)?.releaseKey ?? null,
  }
  return { command: `schwartz-worker ${enrollArguments(pairing)}`, expiresAt }
})

/** Whether a signed request is for this node, now (SPEC §6.8). */
export const checkFresh = Effect.fnUntraced(function* (request: {
  readonly node: string
  readonly signedAt: string
}) {
  const { keyId } = yield* CoordinatorKey
  if (request.node !== keyId) return yield* new RequestRefused({ reason: "wrong-node" })
  if (Math.abs(Date.parse(request.signedAt) - (yield* now)) > MAX_CLOCK_SKEW_MS)
    return yield* new RequestRefused({ reason: "clock-skew" })
})

const refused = (reason: "bad-token" | EnrollmentEnd): EnrollmentStatus => ({
  status: "refused",
  reason,
})
const pending = (machineKeyId: string, expiresAt: string): EnrollmentStatus => ({
  status: "pending",
  fingerprintWords: fingerprintWordsOf(machineKeyId),
  expiresAt,
})
const enrolled = ({ enrollment }: WorkerRow): EnrollmentStatus => ({
  status: "enrolled",
  record: enrollment,
})

/** When and why a machine stopped waiting for its operator. Null while it waits, or once enrolled. */
const endOf = (
  { state, expiresAt, endedAt }: EnrollmentRow,
  at: number,
): { readonly at: Date; readonly reason: EnrollmentEnd } | null => {
  if (state === "confirmed") return null
  if (endedAt !== null)
    return { at: endedAt, reason: state === "voided" ? "token-reused" : "discarded" }
  return expiresAt.getTime() <= at ? { at: expiresAt, reason: "expired" } : null
}

/** One try per token. A second request with it voids what the first one began (SPEC §4.3). */
const consumeToken = Effect.fnUntraced(function* (token: string) {
  const sql = yield* SqlClient.SqlClient
  const tokenSha = shaOf(token)
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [row] = yield* rowsOf(EnrollmentTokenRow)(
        sql`SELECT * FROM enrollment_tokens WHERE token_sha = ${tokenSha} FOR UPDATE`,
      )
      if (row === undefined) return null
      if (row.usedAt !== null) {
        yield* sql`UPDATE enrollments SET state = 'voided', ended_at = ${iso(yield* now)}
          WHERE token_sha = ${tokenSha} AND state = 'pending'`
        return null
      }
      const at = yield* now
      yield* sql`UPDATE enrollment_tokens SET used_at = ${iso(at)} WHERE token_sha = ${tokenSha}`
      return row.expiresAt.getTime() > at ? row : null
    }),
  )
})

const workerByKey = Effect.fnUntraced(function* (machineKeyId: string) {
  const sql = yield* SqlClient.SqlClient
  const [worker] = yield* rowsOf(WorkerRow)(
    sql`SELECT * FROM workers WHERE machine_key_id = ${machineKeyId}`,
  )
  if (worker !== undefined && worker.revokedAt !== null)
    return yield* new RequestRefused({ reason: "revoked-key" })
  return worker
})

/** The token is spent before anything else is judged, as the spec orders it. */
export const requestEnrollment = Effect.fnUntraced(function* (
  request: EnrollmentRequest,
  address: string,
) {
  const sql = yield* SqlClient.SqlClient
  yield* checkFresh(request)
  const token = request.token === null ? null : yield* consumeToken(request.token)
  if (!verifyObject(request.machinePublicKey, request))
    return yield* new RequestRefused({ reason: "bad-signature" })
  if (token === null) return refused("bad-token")
  const worker = yield* workerByKey(request.machineKeyId)
  if (worker !== undefined) return enrolled(worker)
  const at = yield* now
  const expiresAt = iso(at + PAIRING_MS)
  yield* sql`INSERT INTO enrollments ${sql.insert({
    id: randomUUID(),
    tokenSha: token.tokenSha,
    operatorId: token.operatorId,
    machine: JSON.stringify(machineOf(request)),
    address,
    requestedAt: iso(at),
    expiresAt,
  })}`
  return pending(request.machineKeyId, expiresAt)
})

/** How the machine's latest request stands. */
export const enrollmentStatus = Effect.fnUntraced(function* (request: EnrollmentStatusRequest) {
  const sql = yield* SqlClient.SqlClient
  const [latest] = yield* rowsOf(EnrollmentRow)(
    sql`SELECT * FROM enrollments WHERE machine_key_id = ${request.machineKeyId}
      ORDER BY requested_at DESC LIMIT 1`,
  )
  const worker = yield* workerByKey(request.machineKeyId)
  const publicKey = worker?.enrollment.machinePublicKey ?? latest?.machine.machinePublicKey
  if (publicKey === undefined) return yield* new RequestRefused({ reason: "unknown-key" })
  if (!verifyObject(publicKey, request))
    return yield* new RequestRefused({ reason: "bad-signature" })
  yield* checkFresh(request)
  if (worker !== undefined) return enrolled(worker)
  if (latest === undefined) return yield* Effect.die("an unknown key was let through")
  const end = endOf(latest, yield* now)
  if (end !== null) return refused(end.reason)
  return pending(latest.machineKeyId, latest.expiresAt.toISOString())
})

/** How long a machine that ended stays in the list, so that its operator learns what happened. */
const SHOW_ENDED_MS = 10 * 60_000

/** Only the operator whose token it was sees it, the owner included. */
export const pendingEnrollments = Effect.fnUntraced(function* (operatorId: string) {
  const sql = yield* SqlClient.SqlClient
  const at = yield* now
  const rows = yield* rowsOf(EnrollmentRow)(
    sql`SELECT * FROM enrollments WHERE operator_id = ${operatorId} AND state <> 'confirmed'
      AND coalesce(ended_at, expires_at) > ${iso(at - SHOW_ENDED_MS)} ORDER BY requested_at`,
  )
  return rows.map((row): PendingEnrollment => {
    const { id, machine, address, requestedAt, expiresAt } = row
    const end = endOf(row, at)
    return {
      enrollmentId: id,
      fingerprintWords: fingerprintWordsOf(machine.machineKeyId),
      platform: machine.platform,
      hardwareProfile: machine.hardwareProfile,
      hardwareClass: machine.hardwareClass,
      attestationTier: "none",
      address,
      requestedAt: requestedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      endedAt: end?.at.toISOString() ?? null,
      endedReason: end?.reason ?? null,
    }
  })
})

/**
 * Locks an enrollment inside a transaction, and fails unless it still waits. Another operator's
 * does not exist.
 */
const lockPending = Effect.fnUntraced(function* (operatorId: string, id: string) {
  const sql = yield* SqlClient.SqlClient
  const [row] = yield* rowsOf(EnrollmentRow)(
    sql`SELECT * FROM enrollments WHERE id = ${id} AND operator_id = ${operatorId} FOR UPDATE`,
  )
  if (row === undefined) return yield* new NotFound()
  if (row.state === "confirmed") return yield* new Conflict({ reason: "already-enrolled" })
  // The time is read once the lock is held.
  const end = endOf(row, yield* now)
  if (end !== null) return yield* new Conflict({ reason: end.reason })
  return row
})

export const confirmOptions = Effect.fnUntraced(function* (operatorId: string, id: string) {
  const sql = yield* SqlClient.SqlClient
  yield* sql.withTransaction(lockPending(operatorId, id))
  return yield* passkeyOptions({ purpose: "confirm-enrollment", operatorId, subject: id })
})

/** The operator compared the words, and says so with a passkey: the machine is a worker now. */
export const confirmEnrollment = Effect.fnUntraced(function* (
  operator: { readonly operatorId: string; readonly handle: string },
  id: string,
  response: unknown,
) {
  const sql = yield* SqlClient.SqlClient
  const { operatorId, handle } = operator
  yield* sql.withTransaction(lockPending(operatorId, id))
  const { assertion } = yield* verifyAssertion(response, {
    purpose: "confirm-enrollment",
    operatorId,
    subject: id,
  })
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const { machine } = yield* lockPending(operatorId, id)
      if ((yield* admitWorker(machine, { id: operatorId, handle }, assertion)) === null)
        return yield* new Conflict({ reason: "already-enrolled" })
      yield* sql`UPDATE enrollments
        SET state = 'confirmed', assertion = ${JSON.stringify(assertion)} WHERE id = ${id}`
    }),
  )
})

export const discardEnrollment = Effect.fnUntraced(function* (operatorId: string, id: string) {
  const sql = yield* SqlClient.SqlClient
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* lockPending(operatorId, id)
      yield* sql`UPDATE enrollments SET state = 'discarded', ended_at = ${iso(yield* now)}
        WHERE id = ${id}`
    }),
  )
})
