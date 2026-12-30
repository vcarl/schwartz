/** `node services/verifier/src/main.ts run [--once]`: SPEC §5.1. Never talks to workers. */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { ArtifactStore } from "@schwartz/artifact-store"
import { layerDatabase } from "@schwartz/db-schema"
import { pullSandboxImage, removeLeftovers, SandboxUnavailable } from "@schwartz/scorers"
import { Duration, Effect, Layer } from "effect"
import { drain } from "./grade.ts"

const [command, ...flags] = process.argv.slice(2)
if (command !== "run" || flags.some((f) => f !== "--once")) {
  process.stderr.write("usage: main.ts run [--once]\n")
  process.exit(2)
}

const RETRY_MS = 60_000

// Containers of a verifier that crashed; failing to reach Docker here is the loop's business.
const cleanup = removeLeftovers.pipe(
  Effect.catchCause((c) =>
    Effect.sync(() => process.stderr.write(`leftover cleanup skipped: ${String(c)}\n`)),
  ),
)

// Until it is there, results that need the sandbox are set aside (SPEC §5.2 boundary 3).
const fetchImage = (pull: typeof pullSandboxImage) =>
  pull.pipe(
    Effect.catch((e) =>
      Effect.sync(() =>
        process.stderr.write(
          `the sandbox's image could not be fetched, so answers that are code wait: ${e.reason}\n`,
        ),
      ),
    ),
  )

// `--once` waits for the image, but not for a pull that never ends.
const limitedPull = pullSandboxImage.pipe(
  Effect.timeoutOrElse({
    duration: "10 minutes",
    orElse: () => Effect.fail(new SandboxUnavailable({ reason: "no end after 10 minutes" })),
  }),
)

const once = drain(new Map(), Number.POSITIVE_INFINITY).pipe(
  Effect.tap(({ graded, failed }) =>
    Effect.sync(() => {
      process.stdout.write(`${JSON.stringify({ graded, failed })}\n`)
      if (failed > 0) process.exitCode = 1
    }),
  ),
)

// A database or store outage is logged and retried with backoff (1 s up to 30 s); the process stays up.
const forever = Effect.gen(function* () {
  // Beside the grading. Again and again, as someone may clean up Docker's images meanwhile.
  yield* fetchImage(pullSandboxImage).pipe(
    Effect.andThen(Effect.sleep(RETRY_MS)),
    Effect.forever,
    Effect.forkChild,
  )
  const failures = new Map<string, number>()
  const worked = new Map<string, number>()
  let backoff = 1
  while (true) {
    const pass = yield* Effect.result(drain(failures, RETRY_MS, undefined, worked))
    if (pass._tag === "Success") backoff = 1
    else {
      process.stderr.write(
        `verifier pass failed, retrying in ${backoff}s: ${String(pass.failure)}\n`,
      )
      backoff = Math.min(backoff * 2, 30)
    }
    yield* Effect.sleep(Duration.seconds(pass._tag === "Success" ? 1 : backoff))
  }
})

const program = cleanup.pipe(
  Effect.andThen(
    flags.includes("--once") ? fetchImage(limitedPull).pipe(Effect.andThen(once)) : forever,
  ),
)

program.pipe(
  Effect.provide(Layer.mergeAll(layerDatabase, ArtifactStore.layer)),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain(),
)
