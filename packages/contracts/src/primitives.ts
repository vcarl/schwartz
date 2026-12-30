/** Bounded building blocks for every wire schema. All of them decode to themselves. */
import { Schema } from "effect"

/** Upper bounds on what one hostile message can make a reader hold (SPEC §5.2). */
export const LIMITS = {
  /** Any JSON request or response body. */
  bodyBytes: 4 * 1024 * 1024,
  /** One input blob or model spec. */
  blobBytes: 1024 * 1024,
  /** A whole result body, whatever its ticket allows. */
  resultBytes: 128 * 1024 * 1024,
  inputs: 2_000,
  samples: 100,
  executions: 10_000,
  tokens: 131_072,
  /** Any token count a runtime reports for one execution, prompt included. */
  reportedTokens: 10_000_000,
  /** Any duration in one execution: seven days, the longest a ticket can live. */
  durationMs: 7 * 24 * 3600 * 1000,
  tokensPerSecond: 1e12,
  memoryBytes: 2 ** 50,
  /** UTF-16 units in each of a model's output fields. */
  output: 1024 * 1024,
} as const

const matching = (re: RegExp, description: string) =>
  Schema.String.check(Schema.isPattern(re, { description }))

/** SHA-256, lowercase hex (SPEC §6). */
export const Digest = matching(/^[0-9a-f]{64}$/, "SHA-256 hex")
export type Digest = typeof Digest.Type

/** Digest of a public key's SPKI bytes (SPEC §6.4). A node's id is its first coordinator key's id. */
export const KeyId = Digest
export type KeyId = Digest

/** A full git object id, SHA-1 or SHA-256. It names a commit; it proves nothing. */
export const CommitId = matching(/^([0-9a-f]{40}|[0-9a-f]{64})$/, "git commit id")

export const Uuid = matching(
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  "lowercase UUID",
)

/** First 12 hex characters of the machine key id. */
export const WorkerId = matching(/^[0-9a-f]{12}$/, "worker id")

// The last character of unpadded base64url carries leftover bits. Requiring them to be zero
// leaves exactly one spelling per value.
/** P-256 SPKI, base64url (91 bytes). */
export const PublicKey = matching(/^[A-Za-z0-9_-]{121}[AQgw]$/, "P-256 SPKI, base64url")
/** Raw r||s, base64url (64 bytes). */
export const Signature = matching(/^[A-Za-z0-9_-]{85}[AQgw]$/, "P-256 signature, base64url")
/** 256 random bits, base64url (SPEC §6.1). */
export const Nonce = matching(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/, "256 bits, base64url")

/** 128 random bits, base64url: an invite, an enrollment token (SPEC §4.2, §4.3). */
export const Token = matching(/^[A-Za-z0-9_-]{21}[AQgw]$/, "128 bits, base64url")

export const Handle = matching(/^[a-z0-9][a-z0-9-]{1,31}$/, "operator handle")
export const ReleaseId = matching(/^\d{4}\.\d{1,3}(\.\d{1,3})?(-rc\d{1,3})?$/, "release id")

/** Exactly what `Date#toISOString` writes, so each instant has one spelling. */
export const Timestamp = matching(
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/,
  "ISO-8601 UTC with milliseconds",
).check(
  Schema.makeFilter((s) => {
    const ms = Date.parse(s)
    return !Number.isNaN(ms) && new Date(ms).toISOString() === s
  }),
)

/** One line of printable text. */
export const Label = (max: number) =>
  Schema.String.check(
    Schema.isBetweenLength(1, max),
    Schema.isPattern(/^\P{Cc}*$/u),
    Schema.makeFilter((s) => s.isWellFormed()),
  )

/** Free text that Postgres can hold: no NUL, no lone surrogates. */
export const Text = (max: number) =>
  Schema.String.check(
    Schema.isMaxLength(max),
    Schema.makeFilter((s) => s.isWellFormed() && !s.includes("\0")),
  )

export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0))
/** The most tokens one answer may take, reasoning included: a job's one limit (SPEC §7.2). */
export const TokenLimit = PositiveInt.check(Schema.isLessThanOrEqualTo(LIMITS.tokens))
export type TokenLimit = typeof TokenLimit.Type
export const NonNegative = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

/** Below 2^31: some runtimes read 2^32 - 1 as "pick a seed yourself". */
export const Seed = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 ** 31 - 1 }))

export const ListOf = <S extends Schema.Constraint>(item: S, max: number) =>
  Schema.Array(item).check(Schema.isMaxLength(max))

/** A bounded list of digests with no repeats. */
export const DigestList = (max: number) =>
  Schema.Array(Digest).check(
    Schema.isBetweenLength(1, max),
    Schema.makeFilter((xs) => new Set(xs).size === xs.length || "Expected no repeated digest"),
  )

/** The only requester v1 permits (SPEC §6.1). */
export const Requester = Schema.Literal("owner")

export const AttestationTier = Schema.Literals(["apple", "none"])
/** Rechecks are out of scope until something compares them; `eval` is the only workload yet. */
export const Workload = Schema.Literal("eval")
export const Platform = Schema.Literals(["macos", "linux"])

/** A machine key's fingerprint, from `fingerprintWordsOf` (SPEC §4.3). */
export const FingerprintWords = Schema.Array(matching(/^[a-z]{3,9}$/, "a word")).check(
  Schema.isBetweenLength(6, 6),
)

interface Gpu {
  readonly model: string
  readonly memoryBytes: number
}
/** The one order a profile may list its GPUs in, so that equal hardware has an equal id. */
export const sortedGpus = <G extends Gpu>(gpus: ReadonlyArray<G>): Array<G> =>
  gpus.toSorted((a, b) =>
    a.model === b.model ? a.memoryBytes - b.memoryBytes : a.model < b.model ? -1 : 1,
  )

export const HardwareProfile = Schema.Struct({
  chip: Label(128),
  cpuCores: PositiveInt,
  memoryBytes: PositiveInt,
  /** One per device, from `sortedGpus`. Empty: the runtime uses the CPU or memory shared with it. */
  gpus: ListOf(Schema.Struct({ model: Label(128), memoryBytes: PositiveInt }), 16).check(
    Schema.makeFilter(
      (gpus) =>
        sortedGpus(gpus).every((g, i) => g === gpus[i]) ||
        "Expected GPUs sorted by model, then memory",
    ),
  ),
  os: Label(64),
})
export type HardwareProfile = typeof HardwareProfile.Type

/** Too many requests from one address in a minute. */
export class RateLimited extends Schema.TaggedError<RateLimited>()(
  "RateLimited",
  {},
  { httpApiStatus: 429 },
) {}

/** How a worker takes updates (SPEC §4.16). Only its operator chooses, on the machine. */
export const UpdateMode = Schema.Literals(["approve", "automatic"])
export type UpdateMode = typeof UpdateMode.Type
export const UpdateState = Schema.Literals([
  /** It runs what the node offers, or the node offers nothing. */
  "current",
  /** For the operator's approval, or for the running job to end. */
  "waiting",
  /** It was refused for what it holds, did not build, or was tried and undone. */
  "failed",
  /** The node offers something this worker may not accept. */
  "refused",
  /** The operator has pinned no release key. */
  "no-key",
])
export type UpdateState = typeof UpdateState.Type
