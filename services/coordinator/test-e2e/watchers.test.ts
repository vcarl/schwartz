/** What feeding the console's event streams costs, counted query by query. */
import { randomUUID } from "node:crypto"
import { expect, layer } from "@effect/vitest"
import { CurrentOperator } from "@schwartz/contracts/console"
import { layerTestDatabase } from "@schwartz/db-schema/testing"
import { Effect, Layer, Queue, Stream, Tracer } from "effect"
import { HttpServerRequest } from "effect/http"
import { SqlClient } from "effect/sql"
import { iso } from "../src/node.ts"
import { newToken, shaOf } from "../src/token.ts"
import { events, Watchers } from "../src/views.ts"

/** Every query run through these layers. */
const spans: Array<Tracer.NativeSpan> = []
const Recording = Layer.succeed(
  Tracer.Tracer,
  Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    },
  }),
)
const sessionQueries = () =>
  spans.filter((s) => String(s.attributes.get("db.query.text")).includes("FROM sessions")).length

layer(Watchers.layer.pipe(Layer.provideMerge(layerTestDatabase), Layer.provideMerge(Recording)), {
  // Real time: the watchers pause between changes.
  excludeTestServices: true,
})("event streams", (it) => {
  it.effect("ask about sessions once per change, however many streams are open", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const streams: Array<Queue.Dequeue<string, unknown>> = []
      for (const handle of ["ann", "bob", "cat", "dan"]) {
        const [operatorId, token] = [randomUUID(), newToken()]
        const at = iso(Date.now())
        const expiresAt = iso(Date.now() + 3_600_000)
        yield* sql`INSERT INTO operators ${sql.insert({ id: operatorId, handle, role: "owner", admittedAt: at })}`
        yield* sql`INSERT INTO sessions ${sql.insert({ tokenSha: shaOf(token), operatorId, createdAt: at, expiresAt })}`
        const request = HttpServerRequest.fromWeb(
          new Request("http://localhost/", { headers: { cookie: `session=${token}` } }),
        )
        for (let i = 0; i < 3; i++) {
          const stream = yield* events.pipe(
            Effect.provideService(HttpServerRequest.HttpServerRequest, request),
            Effect.provideService(CurrentOperator, { operatorId, handle, role: "owner" }),
          )
          const views = yield* Queue.unbounded<string>()
          yield* stream.pipe(
            Stream.runForEach(({ view }) => Queue.offer(views, view)),
            Effect.forkScoped,
          )
          streams.push(views)
        }
      }
      /** Until every stream has been told of this view, whatever else it was told. */
      const told = (view: string) =>
        Effect.forEach(streams, (views) =>
          Effect.gen(function* () {
            while ((yield* Queue.take(views)) !== view) {}
          }),
        )
      yield* told("usage") // The last view that a new stream names.

      // The listener may still be starting, and then tells everybody everything once.
      const announce = sql`SELECT pg_notify('console', 'jobs:')`
      yield* announce.pipe(
        Effect.andThen(Effect.sleep("100 millis")),
        Effect.repeat({ until: () => Effect.map(Queue.size(streams[0] as never), (n) => n > 0) }),
      )
      yield* told("jobs")
      yield* Effect.sleep("1 second")
      for (const views of streams) yield* Queue.clear(views)

      const before = sessionQueries()
      for (let i = 0; i < 10; i++) {
        yield* announce
        yield* told("jobs")
      }
      // Each change waits for the one before it to reach all 12 streams, so none are merged.
      expect(sessionQueries() - before).toBe(10)
    }),
  )
})
