/** The coordinator's command line. Every command prints JSON on stdout and logs on stderr. */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { ArtifactStore } from "@schwartz/artifact-store"
import { layerDatabase, migrate } from "@schwartz/db-schema"
import { Cause, Console, Effect, Layer, Logger } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { HttpServer } from "effect/http"
import { logCoordinatorKey, requireLoggedKey } from "./log.ts"
import { CoordinatorKey, keygen, OwnerError, Settings } from "./node.ts"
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
  Command.withDescription("Accounts of people who have signed up"),
  Command.withSubcommands([
    Command.make("reset", { handle: Argument.String("handle") }, ({ handle }) =>
      printed(resetAccount(handle)).pipe(database),
    ).pipe(
      Command.withDescription(
        "Remove an account's passkeys and sessions, for one that is lost or stolen; prints its machines and the accounts it invited",
      ),
    ),
  ]),
)
const runtime = Command.make("runtime").pipe(
  Command.withDescription("The runtime builds that workers may run"),
  Command.withSubcommands([
    Command.make(
      "add",
      { family: Argument.String("family"), digest: Argument.String("digest") },
      ({ family, digest }) => printed(addRuntime(family, digest)).pipe(database),
    ).pipe(
      Command.withDescription(
        "Register a runtime build, by its digest, for a family such as llamacpp",
      ),
    ),
    Command.make("add-supported", {}, () => printed(addSupportedRuntimes).pipe(database)).pipe(
      Command.withDescription(
        "Register every llama.cpp build that the worker's installer can install",
      ),
    ),
  ]),
)
const model = Command.make("model").pipe(
  Command.withDescription("The models that jobs may use"),
  Command.withSubcommands([
    Command.make(
      "add",
      { ...file("modelspec.json"), sources: Flag.String("sources").pipe(Flag.optional) },
      ({ file, sources }) => printed(addModel(file, sources)).pipe(database),
    ).pipe(
      Command.withDescription(
        "Add a model from its spec, or give one new download sources; prints its digest",
      ),
    ),
  ]),
)
const job = Command.make("job").pipe(
  Command.withDescription("The queue of jobs"),
  Command.withSubcommands([
    Command.make("add", file("job.json"), ({ file }) =>
      printed(addJob(file)).pipe(database, store, settings),
    ).pipe(
      Command.withDescription(
        "Queue a job from a file; prints its id, and warns if no worker can take it",
      ),
    ),
    Command.make("requeue", jobId, ({ jobId }) => printed(requeueJob(jobId)).pipe(database)).pipe(
      Command.withDescription("Queue a job again that ran out of attempts, with 5 more"),
    ),
    Command.make("show", jobId, ({ jobId }) =>
      printed(showJob(jobId)).pipe(database, settings),
    ).pipe(Command.withDescription("Show a job's state, why it waits, and its receipts")),
  ]),
)
const repository = Command.make("repository").pipe(
  Command.withDescription("The git repository with the code that this node and its workers run"),
  Command.withSubcommands([
    Command.make("create", { from: Argument.String("from") }, ({ from }) =>
      printed(createRepository(from)),
    ).pipe(
      Command.withDescription(
        "Make REPOSITORY_DIR from a clone, with the commit that is checked out there",
      ),
    ),
    Command.make("token", {}, () => printed(createPushToken).pipe(database)).pipe(
      Command.withDescription(
        "Make a new push token, which ends the one before it; prints it once",
      ),
    ),
    Command.make("revoke", {}, () => printed(revokePushToken).pipe(database)).pipe(
      Command.withDescription("End the push token without making a new one"),
    ),
  ]),
)

const coordinator = Command.make("coordinator").pipe(
  Command.withSubcommands([
    Command.make("keygen", {}, () => printed(keygen)).pipe(
      Command.withDescription(
        "Make the node's signing key at COORDINATOR_KEY_FILE; refuses to overwrite one",
      ),
    ),
    Command.make("migrate", {}, () => printed(migrateAll).pipe(database, store, key)).pipe(
      Command.withDescription(
        "Prepare the database and the bucket, for a first start or a new version",
      ),
    ),
    Command.make("serve", {}, () => serve.pipe(database, store, key)).pipe(
      Command.withDescription("Run the coordinator until SIGTERM"),
    ),
    Command.make(
      "enroll",
      { ...file("request.json"), operator: Flag.String("operator") },
      ({ file, operator }) => printed(enroll(file, operator)).pipe(database, key),
    ).pipe(
      Command.withDescription(
        "Enroll a machine by hand from the request that `schwartz-worker init` printed",
      ),
    ),
    Command.make(
      "invite",
      {
        role: Flag.Literals("role", ["owner", "operator"]).pipe(Flag.optional),
        for: Flag.String("for").pipe(Flag.optional),
      },
      ({ role, for: handle }) => printed(inviteWithLink(role, handle)).pipe(database),
    ).pipe(
      Command.withDescription(
        "Print a sign-up link for a new owner or operator, or with --for a new passkey for an account",
      ),
    ),
    Command.make("revoke", { workerId: Argument.String("workerId") }, ({ workerId }) =>
      printed(revoke(workerId)).pipe(database),
    ).pipe(Command.withDescription("Bar a machine's key for good")),
    account,
    runtime,
    model,
    job,
    repository,
    Command.make("usage", jobId, ({ jobId }) => printed(usageOf(jobId)).pipe(database)).pipe(
      Command.withDescription("Print the usage record of each of a job's tickets"),
    ),
  ]),
)

coordinator.pipe(
  Command.run({ version: "unreleased" }),
  // Reported here because `runMain` would do it without the layer below, on stdout.
  Effect.tapCause((cause) => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.void
    // What the owner did is said in our words, without where in the code we said it.
    const error = Cause.squash(cause)
    return error instanceof OwnerError ? Console.error(error.message) : Effect.logError(cause)
  }),
  Effect.provide(Layer.merge(NodeServices.layer, Layer.succeed(Logger.LogToStderr, true))),
  NodeRuntime.runMain({ disableErrorReporting: true }),
)
