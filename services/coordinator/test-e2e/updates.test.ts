/** The update on offer, when reading it again goes wrong (SPEC §5.9). No server, and time by hand. */
import { execFileSync } from "node:child_process"
import { NodeServices } from "@effect/platform-node"
import { expect, it } from "@effect/vitest"
import { digestBytes, generateKeyPair, RELEASE_REF, signObject } from "@schwartz/contracts"
import { ConfigProvider, Deferred, Effect, Fiber, FileSystem, Layer, Sink } from "effect"
import { TestClock } from "effect/testing"
import { Updates } from "../src/updates.ts"

const key = generateKeyPair()

it.effect("a worker that hangs up does not cancel the next try for the others", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dir = yield* fs.makeTempDirectoryScoped()
    const git = (args: ReadonlyArray<string>, input = "") =>
      execFileSync("git", ["-c", "user.name=o", "-c", "user.email=o@example.org", ...args], {
        cwd: dir,
        input,
        encoding: "utf8",
      }).trim()
    git(["init", "--quiet", "--bare"])
    const commit = git(["commit-tree", "-m", "first", git(["mktree"])])
    git(["update-ref", "refs/heads/main", commit])
    const release = (text: string, size = text.length) => {
      const bundle = Buffer.from(text)
      const update = signObject(key, {
        kind: "worker-update" as const,
        commit,
        bundle: digestBytes(bundle),
        size,
        signedAt: "2026-01-01T00:00:00.000Z",
        releaseKey: key.publicKey,
      })
      const blob = (content: string) => git(["hash-object", "-w", "--stdin"], content)
      const tree = `100644 blob ${blob(text)}\tbundle\n100644 blob ${blob(JSON.stringify(update))}\tupdate.json\n`
      git(["update-ref", RELEASE_REF, git(["mktree"], tree)])
      return update
    }

    // The disk: works, is full, or takes its time.
    const writing = yield* Deferred.make<void>()
    const goOn = yield* Deferred.make<void>()
    let disk: "works" | "full" | "slow" = "works"
    let writes = 0
    const Disk = Layer.succeed(FileSystem.FileSystem, {
      ...fs,
      sink: (path, options) => {
        writes++
        if (disk === "full") return fs.sink(`${dir}/missing/file`, options)
        if (disk === "works") return fs.sink(path, options)
        return Sink.unwrap(
          Deferred.succeed(writing, undefined).pipe(
            Effect.andThen(Deferred.await(goOn)),
            Effect.as(fs.sink(path, options)),
          ),
        )
      },
    })

    const first = release("one")
    yield* Effect.gen(function* () {
      const { current, refresh } = yield* Updates
      expect(yield* current).toEqual(first)
      const second = release("two")
      disk = "full"
      yield* refresh
      expect(yield* current).toEqual(first)

      disk = "slow"
      yield* TestClock.adjust("2 minutes")
      const worker = yield* Effect.forkChild(current)
      yield* Deferred.await(writing)
      const hangUp = yield* Effect.forkChild(Fiber.interrupt(worker))
      yield* Effect.yieldNow
      disk = "works"
      yield* Deferred.succeed(goOn, undefined)
      yield* Fiber.join(hangUp)
      expect(yield* current).toEqual(second)

      // Few bytes can unpack to many: what is larger than signed is not written at all.
      const before = writes
      release("x".repeat(1_000), 10)
      yield* refresh
      expect(yield* current).toBeNull()
      expect(writes).toBe(before)
    }).pipe(
      Effect.provide(
        Updates.layer.pipe(
          Layer.provide(Disk),
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({ REPOSITORY_DIR: dir, RELEASE_KEY: key.publicKey }),
            ),
          ),
        ),
      ),
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
)
