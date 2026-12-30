/** The worker update this node offers (SPEC §5.8, §6.9), which the owner pushed to its repository. */
import { createHash } from "node:crypto"
import { PublicKey, Update, verifyObject } from "@schwartz/contracts"
import {
  Config,
  Context,
  Data,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schema,
  Semaphore,
  Stream,
} from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"
import { now, OwnerError } from "./node.ts"
import {
  checkOutForClones,
  lastRelease,
  mainContains,
  offeredBundle,
  PUSH_BYTES,
} from "./repository.ts"

/** How long to wait before the next try, when the release could not be read. */
const RETRY_MS = 60_000

/** The release cannot be offered as it is. Trying again changes nothing. */
class Invalid extends Data.TaggedError("Invalid")<{ readonly why: string }> {}

/**
 * Reads the release when the node starts and after each push. The bundle is kept as a file meanwhile,
 * so that no worker's request starts a process. The checks only catch mistakes: workers trust their
 * own pin.
 */
export class Updates extends Context.Service<
  Updates,
  {
    /** The owner's, from the node's settings: no push reaches it. Null if it is not set. */
    readonly releaseKey: string | null
    readonly current: Effect.Effect<Update | null>
    /** Of the current update. */
    readonly bundleFile: string
    readonly refresh: Effect.Effect<void>
  }
>()("@schwartz/coordinator/Updates") {
  static readonly layer = Layer.effect(
    Updates,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const releaseKey = Option.getOrNull(
        yield* Config.option(Config.NonEmptyString("RELEASE_KEY")),
      )
      if (releaseKey !== null && !Schema.is(PublicKey)(releaseKey))
        // Not repeated here: it may be the private key.
        return yield* new OwnerError({
          message: "RELEASE_KEY must be the public key that `keygen` printed as `releaseKey`",
        })
      const place = Option.getOrNull(yield* Config.option(offeredBundle))
      if (place !== null && releaseKey === null)
        yield* Effect.logWarning(
          "RELEASE_KEY is not set, so this node offers its workers no release, and new workers get no release key to pin (docs/NODE.md, Release to workers).",
        )
      if (place === null || releaseKey === null)
        return { releaseKey, current: Effect.succeed(null), bundleFile: "", refresh: Effect.void }
      /** What the file looks like, so that a change to it is noticed without reading all of it. */
      const look = fs.stat(place).pipe(
        Effect.map(({ ino, mtime, size }) => JSON.stringify([ino, mtime, size].map(String))),
        Effect.orElseSucceed(() => "missing"),
      )
      let offered: { update: Update; version: string; file: string } | null = null
      let retryAt = 0

      const read = Effect.gen(function* () {
        const release = yield* lastRelease
        if (release === null) return null
        if (offered?.version === release.version && offered.file === (yield* look)) return offered
        const update = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Update))(
          release.updateJson,
          { onExcessProperty: "error" },
        ).pipe(Effect.mapError((e) => new Invalid({ why: String(e) })))
        if (update.releaseKey !== releaseKey)
          return yield* new Invalid({
            why: "it is signed with another key than RELEASE_KEY. If the owner did not do that, someone has the push token: run `repository token`",
          })
        if (!verifyObject(releaseKey, update))
          return yield* new Invalid({ why: "its signature does not match" })
        if (release.bundleSize !== update.size || release.bundleSize > PUSH_BYTES)
          return yield* new Invalid({ why: "its bundle has another size than the signed one" })
        if (!(yield* mainContains(update.commit)))
          return yield* new Invalid({ why: `main does not contain its commit ${update.commit}` })
        const hash = createHash("sha256")
        let size = 0
        const next = `${place}.next`
        yield* release.bundle.pipe(
          Stream.tap((chunk) =>
            Effect.sync(() => {
              hash.update(chunk)
              size += chunk.length
            }),
          ),
          Stream.run(fs.sink(next)),
          Effect.tapError(() => Effect.ignore(fs.remove(next))),
        )
        if (size !== update.size || hash.digest("hex") !== update.bundle) {
          yield* fs.remove(next)
          return yield* new Invalid({ why: "its bundle is not the one it names" })
        }
        yield* checkOutForClones(update.commit)
        yield* fs.rename(next, place)
        return { update, version: release.version, file: yield* look }
      })
      const readAgain = read.pipe(
        Effect.catch((e) =>
          Effect.gen(function* () {
            yield* Effect.logWarning(
              `the last release is not offered to workers: ${e._tag === "Invalid" ? e.why : String(e)}`,
            )
            if (e._tag === "Invalid") return null
            // Perhaps the disk is full. The one before stays, if its file does.
            retryAt = (yield* now) + RETRY_MS
            return offered !== null && offered.file === (yield* look) ? offered : null
          }),
        ),
        Effect.flatMap((next) =>
          Effect.sync(() => {
            offered = next
          }),
        ),
        Effect.provide(yield* Effect.context<Effect.Services<typeof read>>()),
      )
      const one = Semaphore.makeUnsafe(1)
      const refresh = one.withPermits(1)(
        Effect.andThen(
          Effect.sync(() => {
            retryAt = 0
          }),
          readAgain,
        ),
      )
      yield* refresh
      const current = one.withPermits(1)(
        Effect.gen(function* () {
          const lost = offered !== null && offered.file !== (yield* look)
          if (retryAt === 0 ? lost : (yield* now) >= retryAt) {
            retryAt = 0
            // For all workers, so it goes on when the one who asked hangs up.
            yield* Effect.uninterruptible(readAgain)
          }
          return offered !== null && offered.file === (yield* look) ? offered.update : null
        }),
      )
      return { releaseKey, current, bundleFile: place, refresh }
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
