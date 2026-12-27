/** `node services/verifier/src/main.ts run [--once]`: SPEC §5.1. Never talks to workers. */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { ArtifactStore } from "@schwartz/artifact-store"
import { layerDatabase } from "@schwartz/db-schema"
import { Duration, Effect, Layer } from "effect"
import { drain } from "./grade.ts"

const [command, ...flags] = process.argv.slice(2)
if (command !== "run" || flags.some((f) => f !== "--once")) {
  process.stderr.write("usage: main.ts run [--once]\n")
  process.exit(2)
}

const program = flags.includes("--once")
  ? drain.pipe(
      Effect.tap((graded) =>
        Effect.sync(() => process.stdout.write(`${JSON.stringify({ graded })}\n`)),
      ),
    )
  : drain.pipe(Effect.andThen(Effect.sleep(Duration.seconds(1))), Effect.forever)

program.pipe(
  Effect.provide(Layer.mergeAll(layerDatabase, ArtifactStore.layer)),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain(),
)
