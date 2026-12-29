/** The worker update this node offers (SPEC §5.8, §6.9): two files that the owner puts in `UPDATE_DIR`. */
import { join } from "node:path"
import { Update, verifyObject } from "@schwartz/contracts"
import { Config, Context, Effect, FileSystem, Layer, Option, Schema } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"

/**
 * Reads the update that is offered now, or null. Read anew each time, so that the owner's copy takes
 * effect without a restart. Checking it here only catches mistakes: workers trust their own pin.
 */
export class Updates extends Context.Service<
  Updates,
  { readonly dir: string; readonly current: Effect.Effect<Update | null> }
>()("@schwartz/coordinator/Updates") {
  static readonly layer = Layer.effect(
    Updates,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = Option.getOrNull(yield* Config.option(Config.NonEmptyString("UPDATE_DIR")))
      if (dir === null) return { dir: "", current: Effect.succeed(null) }
      const file = join(dir, "update.json")
      const current = Effect.gen(function* () {
        if (!(yield* fs.exists(file))) return null
        const update = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Update))(
          yield* fs.readFileString(file),
          { onExcessProperty: "error" },
        )
        if (!verifyObject(update.releaseKey, update))
          return yield* Effect.fail("its signature does not match")
        const { size } = yield* fs.stat(join(dir, `${update.bundle}.bundle`))
        if (Number(size) !== update.size) return yield* Effect.fail("its bundle has another size")
        return update
      }).pipe(
        Effect.catch((e) =>
          Effect.logWarning(`${file} is not offered to workers: ${String(e)}`).pipe(
            Effect.as(null),
          ),
        ),
      )
      return { dir, current }
    }),
  )
}

const notFound = HttpServerResponse.empty({ status: 404 })

/** Open to everyone: it is the source of what runs here, which the license offers to all. */
export const layerUpdates = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const { dir, current } = yield* Updates
    yield* router.add(
      "GET",
      "/updates/:file",
      Effect.gen(function* () {
        const { file } = yield* HttpRouter.params
        const update = yield* current
        if (update === null) return notFound
        if (file === "update.json") return HttpServerResponse.jsonUnsafe(update)
        // Only the current bundle, whose name was decoded as a digest.
        if (file !== "source.bundle" && file !== `${update.bundle}.bundle`) return notFound
        return yield* HttpServerResponse.file(join(dir, `${update.bundle}.bundle`), {
          contentType: "application/octet-stream",
        }).pipe(Effect.orElseSucceed(() => notFound))
      }),
    )
  }),
)
