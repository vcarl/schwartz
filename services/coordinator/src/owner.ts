/** What the owner does from the command line (SPEC §5.2): the registry, the manifest and jobs. */
import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { ArtifactStore, keys } from "@schwartz/artifact-store"
import {
  canonicalBytes,
  Digest,
  decodeStrict,
  digestOf,
  EnrollmentRequest,
  Handle,
  LIMITS,
  ModelSpec,
  RuntimeRef,
  SourcedModel,
  verifyObject,
  WeightsSources,
  workerIdOf,
} from "@schwartz/contracts"
import type { Role } from "@schwartz/contracts/console"
import { JobFile } from "@schwartz/contracts/job-file"
import {
  GradeRow,
  JobRow,
  ModelSpecRow,
  OperatorRow,
  ReceiptRow,
  UsageRecordRow,
  WorkerRow,
} from "@schwartz/db-schema"
import { Effect, FileSystem, Option, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { admitWorker, machineOf } from "./enrollment.ts"
import { appendLog, requireLoggedKey } from "./log.ts"
import { reasonsFor } from "./matching.ts"
import { CoordinatorKey, configuredOrigin, iso, now, OwnerError } from "./node.ts"
import { nonEmpty, rowsOf } from "./sql.ts"
import { newToken, shaOf } from "./token.ts"

const readJson = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(path)
    const json = yield* Effect.try({
      try: (): unknown => JSON.parse(text),
      catch: () => new OwnerError({ message: `${path} is not JSON` }),
    })
    return yield* decodeStrict(schema)(json)
  })

/** The owner vouches for the operator and the machine, so nobody confirms the words (SPEC §4.3). */
export const enroll = Effect.fnUntraced(function* (path: string, handleInput: string) {
  const sql = yield* SqlClient.SqlClient
  const key = yield* CoordinatorKey
  yield* requireLoggedKey
  const handle = yield* decodeStrict(Handle)(handleInput)
  const request = yield* readJson(EnrollmentRequest, path)
  if (!verifyObject(request.machinePublicKey, request))
    return yield* new OwnerError({ message: "the request's signature does not verify" })
  if (request.node !== key.keyId)
    return yield* new OwnerError({ message: "the request is for another node" })
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`INSERT INTO operators ${sql.insert({
        id: randomUUID(),
        handle,
        admittedAt: iso(yield* now),
      })} ON CONFLICT (handle) DO NOTHING`
      const [operator] = yield* rowsOf(OperatorRow)(
        sql`SELECT * FROM operators WHERE handle = ${handle}`,
      )
      if (operator === undefined) return yield* Effect.die("operator was not stored")
      const record = yield* admitWorker(machineOf(request), operator, null)
      return (
        record ??
        (yield* new OwnerError({
          message: `worker ${workerIdOf(request.machineKeyId)} is already enrolled`,
        }))
      )
    }),
  )
})

const INVITE_MS = 7 * 24 * 3600 * 1_000
/** An invite to an existing account is full access to it, so it is short-lived (SPEC §4.3). */
const RECOVERY_MS = 3600 * 1_000

/** An invite is shown once, here; only its digest is kept (SPEC §4.2). */
export const createInvite = Effect.fnUntraced(function* (
  role: Role,
  from: { readonly createdBy?: string; readonly forOperator?: string } = {},
) {
  const sql = yield* SqlClient.SqlClient
  const invite = newToken()
  const at = yield* now
  const expiresAt = iso(at + (from.forOperator === undefined ? INVITE_MS : RECOVERY_MS))
  yield* sql`INSERT INTO invites ${sql.insert({
    tokenSha: shaOf(invite),
    role,
    createdBy: from.createdBy ?? null,
    forOperator: from.forOperator ?? null,
    createdAt: iso(at),
    expiresAt,
  })}`
  return { invite, expiresAt }
})

/** The key is refused from now on. A ticket it holds runs out by itself. */
export const revoke = Effect.fnUntraced(function* (workerId: string) {
  const sql = yield* SqlClient.SqlClient
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [worker] = yield* rowsOf(WorkerRow)(
        sql`UPDATE workers SET revoked_at = ${iso(yield* now)}
          WHERE id = ${workerId} AND revoked_at IS NULL RETURNING *`,
      )
      if (worker === undefined)
        return yield* new OwnerError({ message: `no unrevoked worker ${workerId}` })
      const revoked = { workerId, machineKeyId: worker.machineKeyId }
      yield* appendLog({ type: "key-revoked", payload: revoked })
      return revoked
    }),
  )
})

const accountOf = Effect.fnUntraced(function* (handle: string) {
  const sql = yield* SqlClient.SqlClient
  const [account] = yield* rowsOf(OperatorRow)(
    sql`SELECT * FROM operators WHERE handle = ${handle} FOR UPDATE`,
  )
  return account ?? (yield* new OwnerError({ message: `no account ${handle}` }))
})

/**
 * For the command line, the only place an owner can be invited. Give `role` for a new account, or
 * `handle` to add a passkey to that one (SPEC §4.3).
 */
export const inviteWithLink = Effect.fnUntraced(function* (
  newRole: Option.Option<Role>,
  handle: Option.Option<string>,
) {
  if (Option.isSome(newRole) === Option.isSome(handle))
    return yield* new OwnerError({ message: "give either --role or --for" })
  const { origin } = yield* configuredOrigin
  const account = Option.isSome(handle) ? yield* accountOf(handle.value) : null
  const role = account?.role ?? Option.getOrThrow(newRole)
  const { invite: token, expiresAt } = yield* createInvite(
    role,
    account === null ? {} : { forOperator: account.id },
  )
  const link = `${origin}/#/sign-up/${token}`
  return { token, link, expiresAt, role, ...(account === null ? {} : { handle: account.handle }) }
})

/**
 * Shuts everyone out of an account, for a lost or stolen passkey (SPEC §4.3): its passkeys and
 * sessions, and whatever they could have left open. Its machines and the accounts it invited stay,
 * and are listed: a thief may have added some, which only the owner can tell.
 */
export const resetAccount = Effect.fnUntraced(function* (handle: string) {
  const sql = yield* SqlClient.SqlClient
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const { id } = yield* accountOf(handle)
      // Passkeys first: a sign-in that holds one ends before its session is looked for.
      const passkeys = yield* sql`DELETE FROM passkeys WHERE operator_id = ${id} RETURNING 1`
      const sessions = yield* sql`DELETE FROM sessions WHERE operator_id = ${id} RETURNING 1`
      const tokens = yield* sql`DELETE FROM enrollment_tokens
        WHERE operator_id = ${id} AND used_at IS NULL RETURNING 1`
      const pending =
        yield* sql`UPDATE enrollments SET state = 'discarded', ended_at = ${iso(yield* now)}
        WHERE operator_id = ${id} AND state = 'pending' RETURNING 1`
      const invites = yield* sql`DELETE FROM invites
        WHERE (created_by = ${id} OR for_operator = ${id}) AND used_by IS NULL RETURNING 1`
      const machines = yield* rowsOf(WorkerRow)(
        sql`SELECT * FROM workers WHERE operator_id = ${id} AND revoked_at IS NULL
          ORDER BY enrollment->>'enrolledAt'`,
      )
      const invited = yield* rowsOf(OperatorRow)(
        sql`SELECT o.* FROM invites i JOIN operators o ON o.id = i.used_by
          WHERE i.created_by = ${id} ORDER BY o.admitted_at`,
      )
      return {
        handle,
        machines: machines.map((w) => ({
          workerId: w.id,
          hardwareClass: w.enrollment.hardwareClass,
          enrolledAt: w.enrollment.enrolledAt,
          lastSeenAt: w.lastSeenAt?.toISOString() ?? null,
        })),
        invited: invited.map((o) => ({
          handle: o.handle,
          joinedAt: o.admittedAt.toISOString(),
        })),
        removed: {
          passkeys: passkeys.length,
          sessions: sessions.length,
          enrollmentTokens: tokens.length,
          pendingMachines: pending.length,
          invites: invites.length,
        },
      }
    }),
  )
})

/**
 * Adds a runtime build to the manifest, for every model spec of its family (SPEC §4.5). Adding it
 * again changes nothing, unless it corrects the family.
 */
export const addRuntime = Effect.fnUntraced(function* (familyInput: string, digestInput: string) {
  const sql = yield* SqlClient.SqlClient
  const family = yield* decodeStrict(RuntimeRef.fields.family)(familyInput)
  const digest = yield* decodeStrict(Digest)(digestInput)
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const changed = yield* sql`INSERT INTO runtime_builds AS b ${sql.insert({
        digest,
        family,
        addedAt: iso(yield* now),
      })} ON CONFLICT (digest) DO UPDATE SET family = excluded.family
        WHERE b.family IS DISTINCT FROM excluded.family RETURNING digest`
      if (changed.length > 0)
        yield* appendLog({ type: "runtime-build-added", payload: { digest, family } })
    }),
  )
  return { digest, family }
})

/**
 * Adds every llama.cpp build that this version's workers install (SPEC §4.5), so that nobody has to
 * wait for a digest from the first machine of a platform.
 */
export const addSupportedRuntimes = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const table = fileURLToPath(new URL("../../../apps/worker/image/runtimes.txt", import.meta.url))
  const lines = (yield* fs.readFileString(table)).split("\n")
  const added: Array<{ variant: string; family: string; digest: string }> = []
  for (const [, variant = "", digest = ""] of lines.flatMap((l) => [
    ...l.matchAll(/^build (\S+) (\S+)$/g),
  ]))
    added.push({ variant, ...(yield* addRuntime("llamacpp", digest)) })
  return added
})

/** Builds that serve nothing: migration 2 could not tell what they run. The owner has to say. */
export const warnOfBuildsWithoutFamily = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const builds = yield* sql<{ digest: string }>`
    SELECT digest FROM runtime_builds WHERE family IS NULL ORDER BY added_at, digest`
  for (const { digest } of builds)
    yield* Effect.logWarning(
      `runtime build ${digest} has no runtime family, so its workers get no work: run \`runtime add <family> ${digest}\``,
    )
})

/**
 * `sourcesPath` holds the spec's download sources, a list of `{digest, size, url}` (SPEC §5.4).
 * Adding a spec again changes nothing but its sources, and those only if they are given.
 */
export const addModel = Effect.fnUntraced(function* (
  path: string,
  sourcesPath: Option.Option<string> = Option.none(),
) {
  const sql = yield* SqlClient.SqlClient
  const modelSpec = yield* readJson(ModelSpec, path)
  const weightsSources = Option.isNone(sourcesPath)
    ? []
    : yield* readJson(WeightsSources, sourcesPath.value)
  yield* decodeStrict(SourcedModel)({ modelSpec, weightsSources })
  const digest = digestOf(modelSpec)
  const sources = JSON.stringify(weightsSources)
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const added = yield* sql`INSERT INTO model_specs ${sql.insert({
        digest,
        spec: JSON.stringify(modelSpec),
        sources,
        addedAt: iso(yield* now),
      })} ON CONFLICT DO NOTHING RETURNING digest`
      if (added.length > 0) yield* appendLog({ type: "model-spec-added", payload: { digest } })
      else if (Option.isSome(sourcesPath))
        yield* sql`UPDATE model_specs SET sources = ${sources} WHERE digest = ${digest}`
    }),
  )
  return { modelSpecDigest: digest }
})

/** With top-5 logprobs. For a warning only: `resultBytesLimit` allows more per token. */
const TYPICAL_BYTES_PER_TOKEN = 160

/** Queues a job. The same requester and reference again returns the first job (SPEC §6.7). */
export const addJob = Effect.fnUntraced(function* (path: string) {
  const sql = yield* SqlClient.SqlClient
  const store = yield* ArtifactStore
  const job = yield* readJson(JobFile, path)
  const inputs = job.items.map((item) => ({
    digest: digestOf(item.input),
    bytes: canonicalBytes(item.input),
  }))
  if (inputs.some((i) => i.bytes.length > LIMITS.blobBytes))
    return yield* new OwnerError({ message: `an input is larger than ${LIMITS.blobBytes} bytes` })
  const [model] = yield* rowsOf(ModelSpecRow)(
    sql`SELECT * FROM model_specs WHERE digest = ${job.modelSpecDigest}`,
  )
  if (model === undefined)
    return yield* new OwnerError({ message: `no model spec ${job.modelSpecDigest}` })
  if (model.retired)
    return yield* new OwnerError({
      message: `model spec ${job.modelSpecDigest} is in an old format, which this node no longer runs: add the model again, and use the digest that prints`,
    })
  if (job.maxTokens >= model.spec.contextSize)
    return yield* new OwnerError({
      message: `maxTokens is ${job.maxTokens}, which leaves no room for a prompt in the model's context of ${model.spec.contextSize} tokens: it must be smaller`,
    })

  const tokens = job.items.length * job.samples * job.maxTokens
  if (tokens * TYPICAL_BYTES_PER_TOKEN > LIMITS.resultBytes)
    yield* Effect.logWarning(
      `if every answer runs to the token limit, the result will not fit: ${tokens} tokens take ` +
        `about ${Math.ceil((tokens * TYPICAL_BYTES_PER_TOKEN) / 2 ** 20)} MiB, and the limit is ` +
        `${LIMITS.resultBytes / 2 ** 20} MiB. Consider fewer items or samples.`,
    )

  yield* Effect.forEach(inputs, (i) => store.put(keys.input(i.digest), i.bytes), {
    concurrency: 16,
    discard: true,
  })
  const { jobId } = yield* sql.withTransaction(
    Effect.gen(function* () {
      const id = randomUUID()
      const added = yield* sql`INSERT INTO jobs ${sql.insert({
        id,
        requester: job.requester,
        requesterReference: job.requesterReference,
        workload: job.workload,
        purpose: job.purpose,
        modelSpecDigest: job.modelSpecDigest,
        release: JSON.stringify(job.release),
        requiresAttestation: job.requiresAttestation,
        samples: job.samples,
        tokenLimit: job.maxTokens,
        deadline: job.terms.deadline,
        serviceClass: job.terms.serviceClass,
        queuedAt: iso(yield* now),
      })} ON CONFLICT (requester, requester_reference) DO NOTHING RETURNING id`
      if (added.length === 0) {
        const [first] = yield* rowsOf(JobRow)(
          sql`SELECT * FROM jobs WHERE requester = ${job.requester}
            AND requester_reference = ${job.requesterReference}`,
        )
        return first === undefined ? yield* Effect.die("job was not stored") : { jobId: first.id }
      }
      yield* sql`INSERT INTO job_items ${sql.insert(
        nonEmpty(
          job.items.map((item, position) => ({
            jobId: id,
            position,
            itemKey: item.key,
            inputDigest: digestOf(item.input),
            scorer: JSON.stringify(item.scorer),
          })),
        ),
      )}`
      return { jobId: id }
    }),
  )
  const reason = (yield* reasonsFor([jobId])).get(jobId)
  if (reason !== undefined && !reason.ready)
    yield* Effect.logWarning(`job ${jobId} cannot start yet: ${reason.text}`)
  return { jobId }
})

/** Puts a job that ran out of attempts back in the queue, with 5 more (SPEC §4.6). */
export const requeueJob = Effect.fnUntraced(function* (id: string) {
  const sql = yield* SqlClient.SqlClient
  const [job] = yield* rowsOf(JobRow)(
    sql`UPDATE jobs SET state = 'queued', queued_at = ${iso(yield* now)},
        attempt_limit = attempts + 5
      WHERE id::text = ${id} AND state = 'abandoned'
        AND NOT (SELECT retired FROM model_specs WHERE digest = model_spec_digest) RETURNING *`,
  )
  if (job === undefined)
    return yield* new OwnerError({
      message: `no stopped job ${id} that can run again: \`job show\` says how it stands`,
    })
  return { jobId: job.id, state: job.state, attempts: job.attempts }
})

const jobOf = Effect.fnUntraced(function* (id: string) {
  const sql = yield* SqlClient.SqlClient
  const [job] = yield* rowsOf(JobRow)(sql`SELECT * FROM jobs WHERE id::text = ${id}`)
  return job ?? (yield* new OwnerError({ message: `no job ${id}` }))
})

const GradeOfItem = Schema.Struct({
  ...GradeRow.fields,
  ticketId: Schema.String,
  itemKey: Schema.String,
  sample: Schema.Int,
})

export const showJob = Effect.fnUntraced(function* (id: string) {
  const sql = yield* SqlClient.SqlClient
  const { state, attempts } = yield* jobOf(id)
  const reason = (yield* reasonsFor([id])).get(id)?.text ?? null
  const receipts = yield* rowsOf(ReceiptRow)(
    sql`SELECT r.* FROM receipts r JOIN tickets t ON t.id = r.ticket_id
      WHERE t.job_id = ${id} ORDER BY t.attempt`,
  )
  const grades = yield* rowsOf(GradeOfItem)(
    sql`SELECT g.*, e.ticket_id, e.sample, i.item_key
      FROM grades g
      JOIN executions e ON e.digest = g.execution_digest
      JOIN tickets t ON t.id = e.ticket_id
      JOIN job_items i ON i.job_id = t.job_id AND i.input_digest = e.input_digest
      WHERE t.job_id = ${id} ORDER BY t.attempt, i.position, e.sample, g.scorer_digest`,
  )
  return { jobId: id, state, attempts, reason, receipts: receipts.map((r) => r.receipt), grades }
})

export const usageOf = Effect.fnUntraced(function* (id: string) {
  const sql = yield* SqlClient.SqlClient
  yield* jobOf(id)
  const rows = yield* rowsOf(UsageRecordRow)(
    sql`SELECT * FROM usage_records WHERE job_id = ${id}
      ORDER BY (record->>'attempt')::integer, record->>'recordedAt'`,
  )
  return rows.map((r) => r.record)
})
