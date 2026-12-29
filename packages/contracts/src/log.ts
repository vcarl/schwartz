/** Transparency log entries (SPEC §6.6): public fields and digests only. */
import { Schema } from "effect"
import { canonicalJson, digestBytes } from "./canonical.ts"
import { EnrollmentRecord } from "./enrollment.ts"
import {
  Count,
  Digest,
  Handle,
  KeyId,
  Label,
  PublicKey,
  Timestamp,
  WorkerId,
} from "./primitives.ts"

const entry = <const T extends string, P extends Schema.Constraint>(type: T, payload: P) =>
  Schema.Struct({
    index: Count,
    prevHash: Digest,
    type: Schema.Literal(type),
    payload,
    at: Timestamp,
    hash: Digest,
  })

export const LogEntry = Schema.Union([
  entry("coordinator-key", Schema.Struct({ publicKey: PublicKey, keyId: KeyId })),
  /** Handle only (SPEC §8.1). */
  entry("operator-admitted", Schema.Struct({ handle: Handle })),
  entry("worker-enrolled", EnrollmentRecord),
  entry("key-revoked", Schema.Struct({ workerId: WorkerId, machineKeyId: KeyId })),
  /** Entries from before families were recorded have none (SPEC §6.6). */
  entry(
    "runtime-build-added",
    Schema.Struct({ digest: Digest, family: Schema.optionalKey(Label(32)) }),
  ),
  entry("model-spec-added", Schema.Struct({ digest: Digest })),
  entry(
    "receipt",
    Schema.Struct({
      receiptDigest: Digest,
      resultDigest: Digest,
      ticketDigest: Digest,
      workerId: WorkerId,
      verdict: Schema.Literals(["accepted", "rejected"]),
    }),
  ),
])
export type LogEntry = typeof LogEntry.Type

type EventOf<E> = E extends { readonly type: infer T; readonly payload: infer P }
  ? { readonly type: T; readonly payload: P }
  : never
/** What happened, before it has a place in the chain. */
export type LogEvent = EventOf<LogEntry>

/** `prevHash` of entry 0. */
export const GENESIS_HASH = "0".repeat(64)

/** SHA-256(prevHash ‖ canonical(entry without hash)), with prevHash as its 64 hex characters. */
export const logEntryHash = (e: Omit<LogEntry, "hash">): string => {
  const { index, prevHash, type, payload, at } = e
  return digestBytes(
    new TextEncoder().encode(prevHash + canonicalJson({ index, prevHash, type, payload, at })),
  )
}

/** The entry that follows `previous`; null starts the log. */
export const nextLogEntry = (
  previous: Pick<LogEntry, "index" | "hash"> | null,
  event: LogEvent,
  at: string,
): LogEntry => {
  const body = {
    index: previous === null ? 0 : previous.index + 1,
    prevHash: previous === null ? GENESIS_HASH : previous.hash,
    ...event,
    at,
  }
  return { ...body, hash: logEntryHash(body) }
}

/** Whether `entries` is an unbroken chain from entry 0. */
export const verifyLogChain = (entries: ReadonlyArray<LogEntry>): boolean =>
  entries.every(
    (e, i) =>
      e.index === i &&
      e.prevHash === (entries[i - 1]?.hash ?? GENESIS_HASH) &&
      e.hash === logEntryHash(e),
  )
