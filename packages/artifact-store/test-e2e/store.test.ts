import { expect, layer } from "@effect/vitest"
import { ConfigProvider, Effect, Layer } from "effect"
import { ArtifactStore } from "../src/index.ts"

const endpoint = `http://127.0.0.1:${process.env["SCHWARTZ_S3_PORT"] ?? "58081"}`
const env = {
  S3_ENDPOINT: endpoint,
  // Another name for the same host, to show which one ends up in presigned URLs.
  S3_PUBLIC_ENDPOINT: endpoint.replace("127.0.0.1", "localhost"),
  S3_BUCKET: `store-test-${Date.now()}`,
  S3_ACCESS_KEY_ID: "schwartz",
  S3_SECRET_ACCESS_KEY: "schwartz-local",
}
const text = (s: string) => new TextEncoder().encode(s)
const send = (url: string, init?: RequestInit) =>
  Effect.promise(async () => {
    const response = await fetch(url, init)
    return { status: response.status, body: await response.text() }
  })

layer(
  ArtifactStore.layer.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))),
)("ArtifactStore", (it) => {
  it.effect("puts, gets, copies; tells missing from too large", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore
      yield* store.createBucket
      yield* store.createBucket
      yield* store.put("results/a b", text("hello"))
      yield* store.copy("results/a b", "results/c")
      expect(yield* store.get("results/c", 5)).toEqual(text("hello"))
      expect((yield* Effect.flip(store.get("results/c", 4)))._tag).toBe("ObjectTooLarge")
      expect((yield* Effect.flip(store.get("results/none", 4)))._tag).toBe("ObjectNotFound")
    }),
  )

  it.effect("lists a prefix page by page, and deletes", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore
      yield* store.createBucket
      const before = Date.now()
      for (const key of ["list/a", "list/b", "list/c", "lisu"]) yield* store.put(key, text("x"))
      const first = yield* store.list("list/", "", 2)
      expect(first.map((o) => o.key)).toEqual(["list/a", "list/b"])
      // The store's clock is not this one, and it may count in whole seconds.
      for (const { modified } of first) expect(Math.abs(modified - before)).toBeLessThan(600_000)
      const rest = yield* store.list("list/", "list/b", 2)
      expect(rest.map((o) => o.key)).toEqual(["list/c"])
      yield* store.delete("list/a")
      yield* store.delete("list/a")
      expect((yield* store.list("list/", "")).map((o) => o.key)).toEqual(["list/b", "list/c"])
      expect(yield* store.list("none/", "")).toEqual([])
    }),
  )

  it.effect("presigned URLs reach one object, by one method, at one size (SPEC §5.2)", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore
      yield* store.createBucket
      const upload = yield* store.presignPut("incoming/x", 60, 5)
      expect(new URL(upload).hostname).toBe("localhost")
      expect((yield* send(upload, { method: "PUT", body: "hello!" })).status).toBe(403)
      expect((yield* send(upload, { method: "PUT", body: "hi" })).status).toBe(403)
      expect((yield* send(upload)).status).toBe(403)
      const elsewhere = upload.replace("incoming/x", "results/x")
      expect((yield* send(elsewhere, { method: "PUT", body: "hello" })).status).toBe(403)
      expect((yield* send(upload, { method: "PUT", body: "hello" })).status).toBe(200)

      const download = yield* store.presignGet("incoming/x", 60)
      expect(yield* send(download)).toEqual({ status: 200, body: "hello" })
      expect((yield* send(download, { method: "PUT", body: "evil!" })).status).toBe(403)
      expect((yield* send(download.replace(/\?.*/, ""))).status).toBe(403)
    }),
  )
})
