/** This node's signing key (SPEC §5.5) and its lease settings (SPEC §4.6). */
import {
  exportPrivateKey,
  generateKeyPair,
  importPrivateKey,
  type KeyPair,
} from "@schwartz/contracts"
import { Clock, Config, Context, Data, Effect, FileSystem, Layer, Schema } from "effect"

/** Something the owner has to fix. The message is all they need. */
export class OwnerError extends Data.TaggedError("OwnerError")<{ readonly message: string }> {}

const keyFile = Config.NonEmptyString("COORDINATOR_KEY_FILE")

export class CoordinatorKey extends Context.Service<CoordinatorKey, KeyPair>()(
  "@schwartz/coordinator/CoordinatorKey",
) {
  static readonly layer = Layer.effect(
    CoordinatorKey,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* keyFile
      const pem = yield* fs.readFileString(path)
      // The cause is dropped: it must not carry key material into a log.
      return yield* Effect.try({
        try: () => importPrivateKey(pem),
        catch: () => new OwnerError({ message: `${path} does not hold a P-256 private key` }),
      })
    }),
  )
}

/** Creates the key file. Fails if it exists. */
export const keygen = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const pair = generateKeyPair()
  yield* fs.writeFileString(yield* keyFile, exportPrivateKey(pair), { flag: "wx", mode: 0o600 })
  return { publicKey: pair.publicKey, keyId: pair.keyId }
})

const seconds = (name: string, fallback: number) =>
  Config.schema(
    // The upper bound is the longest an S3 presigned URL can live.
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 * 24 * 3600 })),
    name,
  ).pipe(
    Config.withDefault(fallback),
    Config.map((s) => s * 1_000),
  )

const settings = Config.all({
  acceptMs: seconds("ACCEPT_SECONDS", 120),
  leaseMs: seconds("LEASE_SECONDS", 60),
  ticketMs: seconds("TICKET_SECONDS", 21_600),
  /** How long a worker is not offered a job it released or had rejected. */
  retryMs: seconds("RETRY_SECONDS", 600),
})

export class Settings extends Context.Service<Settings, Config.Success<typeof settings>>()(
  "@schwartz/coordinator/Settings",
) {
  static readonly layer = Layer.effect(Settings, settings)
}

export const iso = (ms: number): string => new Date(ms).toISOString()

/** Coordinator time, which decides every deadline (SPEC §5.5). */
export const now: Effect.Effect<number> = Clock.currentTimeMillis
