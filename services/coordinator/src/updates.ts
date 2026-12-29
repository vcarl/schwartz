/** The worker update this node offers (SPEC §5.8, §6.9), which the owner pushed to its repository. */
import { createHash } from "node:crypto"
import { join } from "node:path"
import { Update, verifyObject } from "@schwartz/contracts"
import { Context, Effect, FileSystem, Layer, Schema, Semaphore, Stream } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"
import { checkOutForClones, lastRelease } from "./repository.ts"

/**
 * Reads the release when the node starts and after each push. The bundle is kept as a file meanwhile,
 * so that no worker's request starts a process. The checks only catch mistakes: workers trust their
 * own pin.
 */
export class Updates extends Context.Service<
  Updates,
  {
    readonly current: Effect.Effect<Update | null>
    readonly bundleFile: string
    readonly refresh: Effect.Effect<void>
  }
>()("@schwartz/coordinator/Updates") {
  static readonly layer = Layer.effect(
    Updates,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "schwartz-update-" })
      const bundleFile = join(dir, "bundle")
      let known: string | null = null
      let update: Update | null = null

      const read = Effect.gen(function* () {
        const release = yield* lastRelease
        if (release === null) return null
        if (release.version === known) return update
        const next = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Update))(
          release.updateJson,
          { onExcessProperty: "error" },
        )
        if (!verifyObject(next.releaseKey, next))
          return yield* Effect.fail("its signature does not match")
        const hash = createHash("sha256")
        let size = 0
        const file = join(dir, "next")
        yield* release.bundle.pipe(
          Stream.tap((chunk) =>
            Effect.sync(() => {
              hash.update(chunk)
              size += chunk.length
            }),
          ),
          Stream.run(fs.sink(file)),
        )
        if (size !== next.size || hash.digest("hex") !== next.bundle)
          return yield* Effect.fail("its bundle is not the one it names")
        yield* checkOutForClones(next.commit)
        yield* fs.rename(file, bundleFile)
        known = release.version
        return next
      })
      const refresh = read.pipe(
        Effect.catch((e) =>
          Effect.logWarning(`the pushed release is not offered to workers: ${String(e)}`).pipe(
            Effect.as(null),
          ),
        ),
        Effect.flatMap((next) =>
          Effect.sync(() => {
            if (next === null) known = null
            update = next
          }),
        ),
        Semaphore.makeUnsafe(1).withPermits(1),
        Effect.provide(yield* Effect.context<Effect.Services<typeof read>>()),
      )
      yield* refresh
      return { current: Effect.sync(() => update), bundleFile, refresh }
    }),
  )
}

const notFound = HttpServerResponse.empty({ status: 404 })

/** Open to everyone: it is the source of what runs here, which the license offers to all. */
export const layerUpdates = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const { bundleFile, current } = yield* Updates
    yield* router.add(
      "GET",
      "/updates/:file",
      Effect.gen(function* () {
        const { file } = yield* HttpRouter.params
        const update = yield* current
        if (update === null) return notFound
        if (file === "update.json") return HttpServerResponse.jsonUnsafe(update)
        if (file !== `${update.bundle}.bundle`) return notFound
        return yield* HttpServerResponse.file(bundleFile, {
          contentType: "application/octet-stream",
        }).pipe(Effect.orElseSucceed(() => notFound))
      }),
    )
  }),
)
