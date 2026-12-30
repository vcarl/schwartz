import { expect, it } from "@effect/vitest"
import { ByteSize, Effect, Layer } from "effect"
import { HttpIncomingMessage, HttpRouter, HttpServer } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { digestOf, LIMITS, SchwartzApi } from "../src/index.ts"
import { digest, now } from "./support.ts"

const Handlers = HttpApiBuilder.group(SchwartzApi, "worker", (handlers) =>
  handlers
    .handle("enroll", () => Effect.die("unused"))
    .handle("enrollment", () => Effect.die("unused"))
    .handle("models", () => Effect.die("unused"))
    .handle("poll", () => Effect.succeed({ assignment: null }))
    .handle("pause", () => Effect.succeed({ pause: null }))
    .handle("heartbeat", () => Effect.succeed({ leaseExpiresAt: now }))
    .handle("release", () => Effect.void)
    .handle("upload", () => Effect.succeed({ url: "https://example.com/x" }))
    .handle("finalize", () => Effect.die("unused")),
)

it("the served API refuses unknown fields and oversized bodies (SPEC §5.2)", async () => {
  const { handler, dispose } = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(SchwartzApi).pipe(
      Layer.provide(Handlers),
      Layer.provide(HttpServer.layerServices),
      Layer.provideMerge(
        Layer.succeed(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(LIMITS.bodyBytes)),
      ),
    ),
  )
  const heartbeat = {
    kind: "heartbeat",
    node: digest,
    machineKeyId: digestOf(1),
    signedAt: now,
    ticketDigest: digest,
    progress: 1,
    signature: "A".repeat(86),
  }
  const post = async (body: object, padding = 0) => {
    const response = await handler(
      new Request("http://localhost/v2/worker/heartbeat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body) + " ".repeat(padding),
      }),
    )
    return response.status
  }
  expect(await post(heartbeat)).toBe(200)
  expect(await post({ ...heartbeat, extra: 1 })).toBe(400)
  expect(await post(heartbeat, 1_000)).toBe(200)
  expect(await post(heartbeat, LIMITS.bodyBytes)).toBe(413)
  await dispose()
})
