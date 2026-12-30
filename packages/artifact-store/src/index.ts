/**
 * The artifact store: immutable objects addressed by SHA-256, plus `incoming/` for uploads that
 * intake has not accepted (SPEC §5.2). Used by services only.
 */
import { AwsClient } from "aws4fetch"
import { Config, Context, Data, Duration, Effect, Layer, Redacted } from "effect"

export class ArtifactStoreError extends Data.TaggedError("ArtifactStoreError")<{
  readonly op: string
  readonly cause: unknown
}> {}
export class ObjectNotFound extends Data.TaggedError("ObjectNotFound")<{ readonly key: string }> {}
export class ObjectTooLarge extends Data.TaggedError("ObjectTooLarge")<{
  readonly key: string
  readonly maxBytes: number
}> {}

/** Where uploads are, before intake has accepted them and after. */
export const INCOMING = "incoming/"

/** Where each kind of object lives. */
export const keys = {
  input: (digest: string) => `inputs/${digest}`,
  result: (digest: string) => `results/${digest}`,
  incoming: (ticketDigest: string) => `${INCOMING}${ticketDigest}`,
} as const

const StoreConfig = Config.all({
  endpoint: Config.NonEmptyString("S3_ENDPOINT"),
  /** The host workers can reach; it goes into presigned URLs. */
  publicEndpoint: Config.NonEmptyString("S3_PUBLIC_ENDPOINT").pipe(
    Config.orElse(() => Config.NonEmptyString("S3_ENDPOINT")),
  ),
  bucket: Config.NonEmptyString("S3_BUCKET"),
  accessKeyId: Config.NonEmptyString("S3_ACCESS_KEY_ID"),
  secretAccessKey: Config.Redacted("S3_SECRET_ACCESS_KEY"),
})

const TIMEOUT = Duration.minutes(2)

/** One `<Contents>` of a listing. Names of ours need no unescaping, and others are left alone. */
const LISTED = /<Contents>.*?<Key>([^<]*)<\/Key>.*?<LastModified>([^<]*)<\/LastModified>/gs

const make = Effect.gen(function* () {
  const cfg = yield* StoreConfig
  const client = new AwsClient({
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: Redacted.value(cfg.secretAccessKey),
    service: "s3",
    region: "auto",
    retries: 3,
  })
  const path = (key: string) => key.split("/").map(encodeURIComponent).join("/")
  const bucketUrl = (endpoint: string) => `${endpoint.replace(/\/+$/, "")}/${cfg.bucket}`
  const url = (key: string) => `${bucketUrl(cfg.endpoint)}/${path(key)}`
  const fail = (op: string) => (cause: unknown) => new ArtifactStoreError({ op, cause })

  /** One request, including reading its response. The signal covers both. */
  const call = <A>(
    op: string,
    input: string,
    init: RequestInit,
    read: (response: Response) => Promise<A>,
  ): Effect.Effect<A, ArtifactStoreError> =>
    Effect.tryPromise({
      try: async (signal) => read(await client.fetch(input, { ...init, signal })),
      catch: fail(op),
    }).pipe(
      Effect.timeoutOrElse({
        duration: TIMEOUT,
        orElse: () => Effect.fail(fail(op)("timed out")),
      }),
    )
  const expectOk = async (response: Response): Promise<void> => {
    await response.arrayBuffer()
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
  }

  const presign = (op: string, key: string, ttlSeconds: number, init: RequestInit) =>
    Effect.tryPromise({
      try: async () => {
        const target = new URL(`${bucketUrl(cfg.publicEndpoint)}/${path(key)}`)
        target.searchParams.set("X-Amz-Expires", String(ttlSeconds))
        const signed = await client.sign(target.toString(), {
          ...init,
          aws: { signQuery: true, allHeaders: true },
        })
        return signed.url
      },
      catch: fail(op),
    })

  return {
    /** Creates the bucket unless it exists. */
    createBucket: call("createBucket", bucketUrl(cfg.endpoint), { method: "PUT" }, (response) =>
      response.status === 409 ? response.arrayBuffer().then(() => {}) : expectOk(response),
    ),

    /** The whole object. Stops reading once past `maxBytes`. */
    get: (
      key: string,
      maxBytes: number,
    ): Effect.Effect<Uint8Array, ArtifactStoreError | ObjectNotFound | ObjectTooLarge> =>
      call("get", url(key), {}, async (response) => {
        if (response.status === 404) {
          await response.arrayBuffer()
          return new ObjectNotFound({ key })
        }
        if (!response.ok) await expectOk(response)
        const chunks: Array<Uint8Array> = []
        let size = 0
        // Returning from the loop cancels the rest of the body.
        for await (const chunk of response.body ?? []) {
          size += chunk.length
          if (size > maxBytes) return new ObjectTooLarge({ key, maxBytes })
          chunks.push(chunk)
        }
        // A plain view, not a copy: results are large.
        const whole = Buffer.concat(chunks)
        return new Uint8Array(whole.buffer, whole.byteOffset, whole.length)
      }).pipe(
        Effect.flatMap((found) =>
          found instanceof Uint8Array ? Effect.succeed(found) : Effect.fail(found),
        ),
      ),

    put: (key: string, bytes: Uint8Array) =>
      call("put", url(key), { method: "PUT", body: new Uint8Array(bytes) }, expectOk),

    /**
     * Copies one object to another key. An upload URL stays usable until it expires, so its object
     * can change after you read it: to keep bytes you have checked, `put` them instead.
     */
    copy: (from: string, to: string) =>
      call(
        "copy",
        url(to),
        { method: "PUT", headers: { "x-amz-copy-source": `/${cfg.bucket}/${path(from)}` } },
        expectOk,
      ),

    /**
     * Up to `limit` objects whose key starts with `prefix`, in order of key, from the first after
     * `after` (a key, or "" to begin). `modified` is the store's own time, in ms.
     */
    list: (prefix: string, after: string, limit = 1_000) =>
      call(
        "list",
        `${bucketUrl(cfg.endpoint)}?${new URLSearchParams({
          "list-type": "2",
          prefix,
          "max-keys": String(limit),
          ...(after === "" ? {} : { "start-after": after }),
        })}`,
        {},
        async (response) => {
          const text = await response.text()
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          return Array.from(text.matchAll(LISTED), ([, key = "", at = ""]) => ({
            key,
            modified: Date.parse(at),
          }))
        },
      ),

    /** Succeeds if there is no such object. */
    delete: (key: string) => call("delete", url(key), { method: "DELETE" }, expectOk),

    /** A URL that a plain GET can use for `ttlSeconds`. */
    presignGet: (key: string, ttlSeconds: number) => presign("presignGet", key, ttlSeconds, {}),

    /** A URL that a plain PUT of exactly `size` bytes can use: content-length is signed. */
    presignPut: (key: string, ttlSeconds: number, size: number) =>
      presign("presignPut", key, ttlSeconds, {
        method: "PUT",
        headers: { "content-length": String(size) },
      }),
  }
})

/** Configured by `S3_ENDPOINT`, `S3_PUBLIC_ENDPOINT`, `S3_BUCKET` and the `S3_*` credentials. */
export class ArtifactStore extends Context.Service<ArtifactStore, Effect.Success<typeof make>>()(
  "@schwartz/artifact-store/ArtifactStore",
) {
  static readonly layer = Layer.effect(ArtifactStore, make)
}
