/** Canonical JSON and digests (SPEC §6), and strict decoding of hostile input (SPEC §5.2). */
import { createHash } from "node:crypto"
import { Effect, Schema } from "effect"

/**
 * Sorted keys (by UTF-16 code unit), no whitespace, undefined properties dropped.
 * Throws on anything JSON cannot hold exactly.
 */
export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return JSON.stringify(value)
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return `[${Array.from(value, canonicalJson).join(",")}]`
  if (typeof value === "object") {
    const fields = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    return `{${fields.join(",")}}`
  }
  throw new TypeError(`not canonical JSON: ${typeof value}`)
}

export const canonicalBytes = (value: unknown): Uint8Array =>
  new TextEncoder().encode(canonicalJson(value))

/** SHA-256 hex of raw bytes. */
export const digestBytes = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex")

/** SHA-256 hex over an object's canonical bytes. For a signed object, include its signature. */
export const digestOf = (value: unknown): string => digestBytes(canonicalBytes(value))

/** Why bytes were refused. Holds no value from them, only field names, escaped and cut short. */
export class DecodeError extends Schema.TaggedError<DecodeError>()("DecodeError", {
  message: Schema.String,
}) {}

const strict = { onExcessProperty: "error" } as const

/** Decodes an unknown value, refusing fields the schema does not name. */
export const decodeStrict = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) => {
  const decode = Schema.decodeUnknownEffect(schema, strict)
  return (input: unknown): Effect.Effect<S["Type"], Schema.SchemaError> => decode(input)
}

/** Refuses invalid UTF-8, and keeps a byte order mark so that it is refused as JSON. */
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/**
 * Real time, not Effect's clock, for the event loop to serve others after a step that held it up.
 * One turn of the loop is not enough: a request needs several round trips to the database.
 */
const PAUSE_MS = 25
/** Call between steps that may be slow, with when the last one began. */
export const pauseAfter = (began: number): Effect.Effect<void> =>
  performance.now() - began > PAUSE_MS
    ? Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, PAUSE_MS)))
    : Effect.void

/** Decodes a content-addressed object: bounded, strict, and byte for byte canonical. */
export const decodeCanonical = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  maxBytes: number,
) => {
  const decode = decodeStrict(schema)
  return Effect.fnUntraced(function* (bytes: Uint8Array): Effect.fn.Return<S["Type"], DecodeError> {
    if (bytes.length > maxBytes)
      return yield* new DecodeError({ message: `larger than ${maxBytes} bytes` })
    const text = yield* Effect.try({
      try: () => utf8.decode(bytes),
      catch: () => new DecodeError({ message: "not UTF-8" }),
    })
    let began = performance.now()
    const json = yield* Effect.try({
      try: (): unknown => JSON.parse(text),
      catch: () => new DecodeError({ message: "not JSON" }),
    })
    yield* pauseAfter(began)
    began = performance.now()
    const value = yield* decode(json).pipe(
      Effect.mapError((e) => new DecodeError({ message: e.message.slice(0, 500).toWellFormed() })),
    )
    yield* pauseAfter(began)
    if (canonicalJson(value) !== text)
      return yield* new DecodeError({ message: "not canonical JSON" })
    return value
  })
}
