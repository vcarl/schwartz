/** Serves the console: its API (SPEC §9.2) and its static build. */
import {
  Conflict,
  ConsoleApi,
  CurrentOperator,
  Forbidden,
  NotFound,
} from "@schwartz/contracts/console"
import { WorkerRow } from "@schwartz/db-schema"
import { Config, Effect, Layer, Option, Schema } from "effect"
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
  HttpStaticServer,
} from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { SqlClient, SqlError } from "effect/sql"
import {
  layerAccess,
  RateLimit,
  signIn,
  signInOptions,
  signOut,
  signUp,
  signUpOptions,
} from "./access.ts"
import {
  confirmEnrollment,
  confirmOptions,
  createEnrollmentToken,
  discardEnrollment,
  pendingEnrollments,
} from "./enrollment.ts"
import { resumedAt } from "./matching.ts"
import { iso, now, OwnerError } from "./node.ts"
import { createInvite, requeueJob, revoke } from "./owner.ts"
import { rowsOf } from "./sql.ts"
import { events, jobs, tickets, usage, workers } from "./views.ts"
import { passkeyOptions, verifyAssertion } from "./webauthn.ts"

type Fault = SqlError.SqlError | Schema.SchemaError | OwnerError
const isFault = (e: unknown): e is Fault =>
  e instanceof SqlError.SqlError || Schema.isSchemaError(e) || e instanceof OwnerError

/** Our own faults are a bare 500, with the cause logged. The rest is in the contract. */
const answer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catch(effect, (e) => (isFault(e) ? Effect.die(e) : Effect.fail(e as Exclude<E, Fault>)))

const Access = HttpApiBuilder.group(ConsoleApi, "access", (handlers) =>
  Effect.gen(function* () {
    const limit = yield* RateLimit
    return handlers
      .handle("signUpOptions", ({ payload }) =>
        limit("sign-up").pipe(
          Effect.andThen(signUpOptions(payload.invite, payload.handle)),
          answer,
        ),
      )
      .handle("signUp", ({ payload }) =>
        limit("sign-up").pipe(Effect.andThen(signUp(payload.invite, payload.response)), answer),
      )
      .handle("signInOptions", () => limit("sign-in").pipe(Effect.andThen(signInOptions), answer))
      .handle("signIn", ({ payload }) =>
        limit("sign-in").pipe(Effect.andThen(signIn(payload.response)), answer),
      )
      .handle("signOut", () => answer(signOut))
  }),
)

const ownerOnly = Effect.gen(function* () {
  const me = yield* CurrentOperator
  if (me.role !== "owner") return yield* new Forbidden({ reason: "owner-only" })
  return me
})

/** An unrevoked worker that this session may act on: the owner any, an operator their own. */
const workerOf = Effect.fnUntraced(function* (workerId: string) {
  const sql = yield* SqlClient.SqlClient
  const { operatorId, role } = yield* CurrentOperator
  const [worker] = yield* rowsOf(WorkerRow)(sql`SELECT * FROM workers WHERE id = ${workerId}`)
  if (worker === undefined || (worker.operatorId !== operatorId && role !== "owner"))
    return yield* new NotFound()
  if (worker.revokedAt !== null) return yield* new Conflict({ reason: "worker-revoked" })
  return worker
})

/** Draining twice keeps the first time. The owner's name replaces an operator's, never the reverse. */
const drain = Effect.fnUntraced(function* (workerId: string) {
  const sql = yield* SqlClient.SqlClient
  const { operatorId, role } = yield* CurrentOperator
  yield* workerOf(workerId)
  yield* sql`UPDATE workers SET drained_at = coalesce(drained_at, ${iso(yield* now)}),
      drained_by = CASE WHEN drained_by IS NULL OR ${role === "owner"}::boolean
        THEN ${operatorId}::uuid ELSE drained_by END
    WHERE id = ${workerId}`
})

/**
 * Ends a drain, and all pauses after failures (SPEC §4.6). One statement, so that an operator cannot undo
 * a drain that the owner is just making.
 */
const resume = Effect.fnUntraced(function* (workerId: string) {
  const sql = yield* SqlClient.SqlClient
  const { operatorId, role } = yield* CurrentOperator
  yield* workerOf(workerId)
  const resumed = yield* sql`UPDATE workers SET drained_at = NULL, drained_by = NULL
    WHERE id = ${workerId} AND (${role === "owner"}::boolean
      OR drained_by IS NULL OR drained_by = ${operatorId}) RETURNING id`
  if (resumed.length === 0) return yield* new Forbidden({ reason: "owner-only" })
  resumedAt.set(workerId, yield* now)
})

const revocation = (operatorId: string, workerId: string) =>
  ({ purpose: "revoke-worker", operatorId, subject: workerId }) as const

const Console = HttpApiBuilder.group(ConsoleApi, "console", (handlers) =>
  handlers
    .handle("session", () => Effect.map(CurrentOperator, ({ handle, role }) => ({ handle, role })))
    .handle("createEnrollmentToken", () =>
      CurrentOperator.pipe(
        Effect.flatMap((me) => createEnrollmentToken(me.operatorId)),
        answer,
      ),
    )
    .handle("enrollments", () =>
      CurrentOperator.pipe(
        Effect.flatMap((me) => pendingEnrollments(me.operatorId)),
        answer,
      ),
    )
    .handle("confirmOptions", ({ params }) =>
      CurrentOperator.pipe(
        Effect.flatMap((me) => confirmOptions(me.operatorId, params.enrollmentId)),
        answer,
      ),
    )
    .handle("confirm", ({ params, payload }) =>
      CurrentOperator.pipe(
        Effect.flatMap((me) => confirmEnrollment(me, params.enrollmentId, payload.response)),
        answer,
      ),
    )
    .handle("discard", ({ params }) =>
      CurrentOperator.pipe(
        Effect.flatMap((me) => discardEnrollment(me.operatorId, params.enrollmentId)),
        answer,
      ),
    )
    .handle("workers", () => answer(workers))
    .handle("drain", ({ params }) => answer(drain(params.workerId)))
    .handle("resume", ({ params }) => answer(resume(params.workerId)))
    .handle("revokeOptions", ({ params }) =>
      Effect.gen(function* () {
        const { operatorId } = yield* CurrentOperator
        yield* workerOf(params.workerId)
        return yield* passkeyOptions(revocation(operatorId, params.workerId))
      }).pipe(answer),
    )
    .handle("revoke", ({ params: { workerId }, payload }) =>
      Effect.gen(function* () {
        const { operatorId } = yield* CurrentOperator
        yield* workerOf(workerId)
        yield* verifyAssertion(payload.response, revocation(operatorId, workerId))
        yield* revoke(workerId).pipe(
          Effect.catchTag("OwnerError", () => new Conflict({ reason: "worker-revoked" })),
        )
      }).pipe(answer),
    )
    .handle("tickets", () => answer(tickets))
    .handle("jobs", () => answer(Effect.andThen(ownerOnly, jobs)))
    .handle("requeueJob", ({ params }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* ownerOnly
        const found = yield* sql`SELECT 1 FROM jobs WHERE id = ${params.jobId}`
        if (found.length === 0) return yield* new NotFound()
        yield* requeueJob(params.jobId).pipe(
          Effect.catchTag("OwnerError", () => new Conflict({ reason: "job-not-abandoned" })),
        )
      }).pipe(answer),
    )
    .handle("usage", () => answer(Effect.andThen(ownerOnly, usage)))
    .handle("createInvite", () =>
      ownerOnly.pipe(
        Effect.flatMap((me) => createInvite("operator", { createdBy: me.operatorId })),
        answer,
      ),
    )
    .handle("events", () => events),
)

const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ")

const SecurityHeaders = HttpRouter.middleware(
  (handler) =>
    Effect.gen(function* () {
      const { url } = yield* HttpServerRequest.HttpServerRequest
      return HttpServerResponse.setHeaders(yield* handler, {
        "content-security-policy": CONTENT_SECURITY_POLICY,
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        ...(url.startsWith("/v1/") ? { "cache-control": "no-store" } : {}),
      })
    }),
  { global: true },
)

/** Whether any part of a path starts with a dot, as `.env` and `.git` do, however it is spelled. */
const isHidden = (url: string) => {
  try {
    return /(?:^|[\\/])\./.test(decodeURIComponent(url.split("?")[0] ?? ""))
  } catch {
    return true
  }
}

/** The build in `CONSOLE_DIR`, if that is set, without its dotfiles. Its own routes lead to index.html. */
const Static = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const directory = yield* Config.option(Config.NonEmptyString("CONSOLE_DIR"))
    if (Option.isNone(directory)) return
    const files = yield* HttpStaticServer.make({
      root: directory.value,
      spa: true,
      cacheControl: "no-cache",
    })
    yield* router.add("GET", "/*", (request) =>
      isHidden(request.url)
        ? Effect.succeed(HttpServerResponse.empty({ status: 404 }))
        : Effect.catch(files, HttpServerRespondable.toResponse),
    )
  }),
)

export const layerConsole = Layer.mergeAll(
  HttpApiBuilder.layer(ConsoleApi).pipe(
    Layer.provide([Access, Console]),
    Layer.provide(layerAccess),
  ),
  Static,
  SecurityHeaders,
)
