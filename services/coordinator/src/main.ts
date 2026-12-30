/** The coordinator's command line. Every command prints JSON on stdout and logs on stderr. */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { ArtifactStore } from "@schwartz/artifact-store"
import { layerDatabase, migrate } from "@schwartz/db-schema"
import { Cause, Console, Effect, Layer, Logger } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { HttpServer } from "effect/http"
import { logCoordinatorKey, requireLoggedKey } from "./log.ts"
import { CoordinatorKey, keygen, Settings } from "./node.ts"
import {
  addJob,
  addModel,
  addRuntime,
  addSupportedRuntimes,
  enroll,
  inviteWithLink,
  requeueJob,
  resetAccount,
  revoke,
  showJob,
  usageOf,
  warnOfBuildsWithoutFamily,
} from "./owner.ts"
import { createPushToken, createRepository, revokePushToken } from "./repository.ts"
import { layerServer } from "./server.ts"
import { keepAlive } from "./tickets.ts"

const print = (value: unknown) => Console.log(JSON.stringify(value))
const printed = <E, R>(effect: Effect.Effect<unknown, E, R>) => Effect.flatMap(effect, print)

const migrateAll = Effect.gen(function* () {
  yield* migrate
  const store = yield* ArtifactStore
  yield* store.createBucket
  yield* logCoordinatorKey
  yield* warnOfBuildsWithoutFamily
  const { publicKey, keyId } = yield* CoordinatorKey
  return { publicKey, keyId }
})

const serve = Effect.gen(function* () {
  yield* requireLoggedKey
  // Before anything can expire, and before a worker can ask (SPEC §5.5).
  yield* keepAlive
  const Ready = Layer.effectDiscard(
    HttpServer.addressFormattedWith((listening) => print({ listening })),
  )
  yield* Layer.launch(Ready.pipe(Layer.provide(layerServer)))
}).pipe(Effect.provide(Settings.layer))

const database = Effect.provide(layerDatabase)
const store = Effect.provide(ArtifactStore.layer)
const key = Effect.provide(CoordinatorKey.layer)
const settings = Effect.provide(Settings.layer)

const file = (name: string) => ({ file: Argument.String(name) })
const jobId = { jobId: Argument.String("jobId") }

const account = Command.make("account").pipe(
  Command.withSubcommands([
    Command.make("reset", { handle: Argument.String("handle") }, ({ handle }) =>
      printed(resetAccount(handle)).pipe(database),
    ),
  ]),
)
const runtime = Command.make("runtime").pipe(
  Command.withSubcommands([
    Command.make(
      "add",
      { family: Argument.String("family"), digest: Argument.String("digest") },
      ({ family, digest }) => printed(addRuntime(family, digest)).pipe(database),
    ),
    Command.make("add-supported", {}, () => printed(addSupportedRuntimes).pipe(database)),
  ]),
)
const model = Command.make("model").pipe(
  Command.withSubcommands([
    Command.make(
      "add",
      { ...file("modelspec.json"), sources: Flag.String("sources").pipe(Flag.optional) },
      ({ file, sources }) => printed(addModel(file, sources)).pipe(database),
    ),
  ]),
)
const job = Command.make("job").pipe(
  Command.withSubcommands([
    Command.make("add", file("job.json"), ({ file }) =>
      printed(addJob(file)).pipe(database, store, settings),
    ),
    Command.make("requeue", jobId, ({ jobId }) => printed(requeueJob(jobId)).pipe(database)),
    Command.make("show", jobId, ({ jobId }) => printed(showJob(jobId)).pipe(database, settings)),
  ]),
)
const repository = Command.make("repository").pipe(
  Command.withSubcommands([
    Command.make("create", { from: Argument.String("from") }, ({ from }) =>
      printed(createRepository(from)),
    ),
    Command.make("token", {}, () => printed(createPushToken).pipe(database)),
    Command.make("revoke", {}, () => printed(revokePushToken).pipe(database)),
  ]),
)

const coordinator = Command.make("coordinator").pipe(
  Command.withSubcommands([
    Command.make("keygen", {}, () => printed(keygen)),
    Command.make("migrate", {}, () => printed(migrateAll).pipe(database, store, key)),
    Command.make("serve", {}, () => serve.pipe(database, store, key)),
    Command.make(
      "enroll",
      { ...file("request.json"), operator: Flag.String("operator") },
      ({ file, operator }) => printed(enroll(file, operator)).pipe(database, key),
    ),
    Command.make(
      "invite",
      {
        role: Flag.Literals("role", ["owner", "operator"]).pipe(Flag.optional),
        for: Flag.String("for").pipe(Flag.optional),
      },
      ({ role, for: handle }) => printed(inviteWithLink(role, handle)).pipe(database),
    ),
    Command.make("revoke", { workerId: Argument.String("workerId") }, ({ workerId }) =>
      printed(revoke(workerId)).pipe(database),
    ),
    account,
    runtime,
    model,
    job,
    repository,
    Command.make("usage", jobId, ({ jobId }) => printed(usageOf(jobId)).pipe(database)),
  ]),
)

coordinator.pipe(
  Command.run({ version: "unreleased" }),
  // Reported here because `runMain` would do it without the layer below, on stdout.
  Effect.tapCause((cause) =>
    Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError(cause),
  ),
  Effect.provide(Layer.merge(NodeServices.layer, Layer.succeed(Logger.LogToStderr, true))),
  NodeRuntime.runMain({ disableErrorReporting: true }),
)
