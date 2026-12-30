/** Serves the worker API (SPEC §6.8), beside the console. Everything a worker sends is hostile (SPEC §5.2). */
import { createServer } from "node:http"
import { NodeHttpServer } from "@effect/platform-node"
import { ArtifactStore, keys } from "@schwartz/artifact-store"
import {
  LIMITS,
  RateLimited,
  RequestRefused,
  resultBytesLimit,
  SchwartzApi,
  type Ticket,
  TicketNotLive,
  UpdatesApi,
  verifyObject,
} from "@schwartz/contracts"
import { WorkerRow } from "@schwartz/db-schema"
import { ByteSize, Config, Effect, Layer, Schedule, Schema } from "effect"
import { HttpIncomingMessage, HttpRouter, HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { SqlClient } from "effect/sql"
import { RateLimit, remoteAddress } from "./access.ts"
import { layerConsole } from "./console.ts"
import { checkFresh, enrollmentStatus, requestEnrollment } from "./enrollment.ts"
import { boundsOf, finalize, Intake } from "./intake.ts"
import { pausesOf } from "./matching.ts"
import { iso, now, Site } from "./node.ts"
import { deleteOrphansDaily } from "./orphans.ts"
import { layerRepository } from "./repository.ts"
import { rowsOf } from "./sql.ts"
import {
  heartbeat,
  lockLiveTicket,
  modelSpecOf,
  modelsFor,
  release,
  sweep,
  ticketFor,
} from "./tickets.ts"
import { layerUpdates, Updates } from "./updates.ts"
import { Watchers } from "./views.ts"

/** The worker whose enrolled, unrevoked key signed this request, for this node, now. */
const identify = Effect.fnUntraced(function* (request: {
  readonly node: string
  readonly machineKeyId: string
  readonly signedAt: string
  readonly signature: string
}) {
  const sql = yield* SqlClient.SqlClient
  const refuse = (reason: RequestRefused["reason"]) => new RequestRefused({ reason })
  const [worker] = yield* rowsOf(WorkerRow)(
    sql`SELECT * FROM workers WHERE machine_key_id = ${request.machineKeyId}`,
  )
  if (worker === undefined) return yield* refuse("unknown-key")
  if (!verifyObject(worker.enrollment.machinePublicKey, request))
    return yield* refuse("bad-signature")
  if (worker.revokedAt !== null) return yield* refuse("revoked-key")
  yield* checkFresh(request)
  return worker
})

/** The same, for a request that shows that the worker is there to work. */
const authenticate = Effect.fnUntraced(function* (request: Parameters<typeof identify>[0]) {
  const sql = yield* SqlClient.SqlClient
  const worker = yield* identify(request)
  // Passes over a worker whose row is locked: its transaction may last, and the next request is near.
  yield* sql`UPDATE workers SET last_seen_at = ${iso(yield* now)}
    WHERE id = (SELECT id FROM workers WHERE id = ${worker.id} FOR UPDATE SKIP LOCKED)`
  return worker
})

/** Only these reach a worker. Anything else is our fault: a bare 500, with the cause logged. */
const answer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catch((e) =>
      e instanceof RequestRefused || e instanceof TicketNotLive || e instanceof RateLimited
        ? Effect.fail(e as Extract<E, RequestRefused | TicketNotLive | RateLimited>)
        : Effect.die(e),
    ),
  )

/** Presigned URLs work for as long as the ticket does. */
const secondsLeft = (ticket: Ticket) =>
  Effect.map(now, (at) => Math.max(1, Math.ceil((Date.parse(ticket.expiresAt) - at) / 1_000)))

const Handlers = HttpApiBuilder.group(SchwartzApi, "worker", (handlers) =>
  handlers
    .handle("enroll", ({ payload }) =>
      Effect.gen(function* () {
        yield* (yield* RateLimit)("enroll")
        return yield* requestEnrollment(payload, yield* remoteAddress)
      }).pipe(answer),
    )
    .handle("enrollment", ({ payload }) => answer(enrollmentStatus(payload)))
    .handle("models", ({ payload }) =>
      Effect.gen(function* () {
        yield* authenticate(payload)
        return { models: yield* modelsFor(payload.runtimeBuilds) }
      }).pipe(answer),
    )
    .handle("poll", ({ payload }) =>
      Effect.gen(function* () {
        const worker = yield* authenticate(payload)
        const ad = payload.advertisement
        if (ad.workerId !== worker.id || !verifyObject(worker.enrollment.machinePublicKey, ad))
          return yield* new RequestRefused({ reason: "bad-signature" })
        const ticket = yield* ticketFor(worker.id, ad)
        if (ticket === null) return { assignment: null }
        const store = yield* ArtifactStore
        const ttl = yield* secondsLeft(ticket)
        const inputs = yield* Effect.forEach(ticket.inputs, (digest) =>
          Effect.map(store.presignGet(keys.input(digest), ttl), (url) => ({ digest, url })),
        )
        const modelSpec = yield* modelSpecOf(ticket.modelSpecDigest)
        return { assignment: { ticket, modelSpec, inputs } }
      }).pipe(answer),
    )
    .handle("pause", ({ payload }) =>
      Effect.gen(function* () {
        const worker = yield* authenticate(payload)
        return { pauses: (yield* pausesOf(worker.id)).map((p) => p.pause) }
      }).pipe(answer),
    )
    .handle("heartbeat", ({ payload }) =>
      Effect.gen(function* () {
        const worker = yield* authenticate(payload)
        const leaseExpiresAt = yield* heartbeat(worker.id, payload.ticketDigest, payload.progress)
        return { leaseExpiresAt }
      }).pipe(answer),
    )
    .handle("release", ({ payload }) =>
      Effect.gen(function* () {
        const worker = yield* authenticate(payload)
        yield* release(worker.id, payload.ticketDigest, payload.reason)
      }).pipe(answer),
    )
    .handle("upload", ({ payload }) =>
      Effect.gen(function* () {
        const worker = yield* authenticate(payload)
        const sql = yield* SqlClient.SqlClient
        const { row } = yield* sql.withTransaction(lockLiveTicket(worker.id, payload.ticketDigest))
        if (payload.size > resultBytesLimit(boundsOf(row.ticket)))
          return yield* new RequestRefused({ reason: "too-large" })
        const store = yield* ArtifactStore
        const ttl = yield* secondsLeft(row.ticket)
        return { url: yield* store.presignPut(keys.incoming(row.digest), ttl, payload.size) }
      }).pipe(answer),
    )
    .handle("finalize", ({ payload }) =>
      Effect.gen(function* () {
        return yield* finalize(yield* authenticate(payload), payload.envelope)
      }).pipe(answer),
    ),
)

const UpdateHandlers = HttpApiBuilder.group(UpdatesApi, "updates", (handlers) =>
  handlers.handle("status", ({ payload }) =>
    Effect.gen(function* () {
      const worker = yield* identify(payload)
      const sql = yield* SqlClient.SqlClient
      yield* sql`UPDATE workers SET update_status = ${JSON.stringify(payload)}::jsonb
        WHERE id = ${worker.id}`
    }).pipe(answer),
  ),
)

/**
 * What a worker from before the contracts changed gets, whatever it asks (SPEC §6.8). Its own words
 * for this reason are "The node refuses our requests (bad-signature). Update the worker". An
 * `assignment: null` would leave it idle without a word, and a 404 would look like an outage.
 */
const OldWorkers = HttpRouter.add(
  "*",
  "/v1/worker/*",
  HttpServerResponse.jsonUnsafe(
    { _tag: "RequestRefused", reason: "bad-signature" } satisfies {
      _tag: RequestRefused["_tag"]
      reason: RequestRefused["reason"]
    },
    { status: 403 },
  ),
)

/** Ends tickets whose lease ran out. A failed round is logged and the next one tries again. */
const Sweeper = Layer.effectDiscard(
  sweep.pipe(
    Effect.catchCause((cause) => Effect.logError("sweep failed", cause)),
    Effect.repeat(Schedule.spaced("1 second")),
    Effect.forkScoped,
  ),
)
const Orphans = Layer.effectDiscard(Effect.forkScoped(deleteOrphansDaily))

/** Both APIs and the console on `HOST`:`PORT`, the sweep and the deletion of old uploads. Provides the `HttpServer`, for its address. */
export const layerServer = Layer.mergeAll(
  HttpRouter.serve(
    Layer.mergeAll(
      HttpApiBuilder.layer(SchwartzApi).pipe(Layer.provide(Handlers)),
      HttpApiBuilder.layer(UpdatesApi).pipe(Layer.provide(UpdateHandlers)),
      OldWorkers,
      layerUpdates,
      Layer.unwrap(Effect.map(Updates, ({ refresh }) => layerRepository(refresh))),
      layerConsole,
    ),
    { disableListenLog: true },
  ),
  Sweeper,
  Orphans,
).pipe(
  Layer.provide([Intake.layer, RateLimit.layer, Watchers.layer, Site.layer, Updates.layer]),
  Layer.provideMerge(
    NodeHttpServer.layerConfig(() => createServer(), {
      host: Config.NonEmptyString("HOST").pipe(Config.withDefault("127.0.0.1")),
      // `Config.Port` refuses 0, which means any free port.
      port: Config.schema(
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65_535 })),
        "PORT",
      ).pipe(Config.withDefault(0)),
      gracefulShutdownTimeout: Config.succeed("5 seconds" as const),
    }),
  ),
  Layer.provide(Layer.succeed(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(LIMITS.bodyBytes))),
)
