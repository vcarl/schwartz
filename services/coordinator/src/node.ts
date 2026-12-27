/** This node's signing key (SPEC §5.5) and its lease settings (SPEC §4.6). */
import { isIP } from "node:net"
import {
  exportPrivateKey,
  generateKeyPair,
  importPrivateKey,
  type KeyPair,
} from "@schwartz/contracts"
import { Clock, Config, Context, Data, Effect, FileSystem, Layer, Option, Schema } from "effect"
import { HttpServer } from "effect/http"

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

/** A bare origin, such as `https://example.org`. */
const originFrom = Effect.fnUntraced(function* (name: string, fallback: string) {
  const text = Option.getOrElse(yield* Config.option(Config.NonEmptyString(name)), () => fallback)
  const url = URL.parse(text)
  if (url === null || url.origin !== text || !/^https?:$/.test(url.protocol))
    return yield* new OwnerError({
      message: `${name} must be an origin such as https://example.org`,
    })
  return url
})

/** `ORIGIN`, or localhost at the port that `serve` listens on. */
const consoleOrigin = Effect.fnUntraced(function* (port: number) {
  const origin = yield* originFrom("ORIGIN", `http://localhost:${port}`)
  if (origin.protocol !== "https:" && origin.hostname !== "localhost")
    return yield* new OwnerError({ message: "ORIGIN must be https, unless it is localhost" })
  return origin
})

/** For a command that runs apart from `serve`, and cannot ask it which free port it took. */
export const configuredOrigin = Effect.gen(function* () {
  const port = yield* Config.Port("PORT").pipe(
    Config.withDefault(0),
    Effect.orElseSucceed(() => 0),
  )
  const origin = yield* consoleOrigin(port)
  if (origin.port === "0")
    return yield* new OwnerError({ message: "set ORIGIN: the invite link starts with it" })
  return origin
})

/** One spelling per address: an IPv4 one may arrive written as IPv6. */
export const plainAddress = (address: string): string => {
  const text = address.trim().replace(/^::ffff:(?=\d+\.)/i, "")
  return isIP(text) === 6 ? (URL.parse(`http://[${text}]`)?.hostname.slice(1, -1) ?? text) : text
}

/**
 * `TRUSTED_PROXY`: the address of the reverse proxy in front of this node, or `none`. A node with
 * an https origin has to say: this process serves plain HTTP, so something stands in front of it.
 */
const trustedProxy = Effect.fnUntraced(function* (origin: URL) {
  const value = Option.getOrNull(yield* Config.option(Config.NonEmptyString("TRUSTED_PROXY")))
  if (value === "none" || (value === null && origin.protocol !== "https:")) return null
  if (value === null || isIP(value) === 0)
    return yield* new OwnerError({
      message:
        "TRUSTED_PROXY must be the IP address that your HTTPS proxy connects from (127.0.0.1 if " +
        "it runs on this machine), or `none`. Without it every visitor seems to come from the " +
        "proxy, and shares one rate limit: a few requests from one of them lock everyone out.",
    })
  return plainAddress(value)
})

/** SPEC §5.2: workers talk to a node only over HTTPS, unless it is on localhost. */
const requireHttps = Effect.fnUntraced(function* (name: string, url: URL, allowHttp: boolean) {
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (local || allowHttp)))
    return yield* new OwnerError({
      message: `${name} must be https, unless it is localhost. For development, set ALLOW_HTTP=1`,
    })
})

/** What `ArtifactStore` puts in presigned URLs, for workers to use. */
const storageUrl = Effect.gen(function* () {
  const text = yield* Config.NonEmptyString("S3_PUBLIC_ENDPOINT").pipe(
    Config.orElse(() => Config.NonEmptyString("S3_ENDPOINT")),
  )
  return (
    URL.parse(text) ??
    (yield* new OwnerError({
      message: "S3_PUBLIC_ENDPOINT must be a URL such as https://s3.example.org",
    }))
  )
})

/** The addresses this node answers on. */
export class Site extends Context.Service<
  Site,
  {
    /** `ORIGIN`: the console's, which passkeys are bound to. */
    readonly origin: URL
    /** `PUBLIC_URL`: the coordinator as workers reach it. */
    readonly publicUrl: URL
    /** The only peer whose `X-Forwarded-For` counts. */
    readonly trustedProxy: string | null
  }
>()("@schwartz/coordinator/Site") {
  static readonly layer = Layer.effect(
    Site,
    Effect.gen(function* () {
      const { address } = yield* HttpServer.HttpServer
      const port = "port" in address ? address.port : 0
      const origin = yield* consoleOrigin(port)
      const publicUrl = yield* originFrom("PUBLIC_URL", origin.origin)
      const allowHttp = Option.contains(yield* Config.option(Config.String("ALLOW_HTTP")), "1")
      if (allowHttp)
        yield* Effect.logWarning(
          "ALLOW_HTTP=1: traffic with workers may be unencrypted. Use it for development only.",
        )
      yield* requireHttps("PUBLIC_URL", publicUrl, allowHttp)
      yield* requireHttps("S3_PUBLIC_ENDPOINT", yield* storageUrl, allowHttp)
      return { origin, publicUrl, trustedProxy: yield* trustedProxy(origin) }
    }),
  )
}

export const iso = (ms: number): string => new Date(ms).toISOString()

/** Coordinator time, which decides every deadline (SPEC §5.5). */
export const now: Effect.Effect<number> = Clock.currentTimeMillis
