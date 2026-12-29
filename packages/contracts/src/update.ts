/**
 * Worker updates (SPEC §4.16, §6.9). Frozen: a worker of any age reads these paths and formats to
 * find the version that replaces it. A new format gets new paths, and nodes go on serving these.
 */
import { Schema } from "effect"
import { digestOf } from "./canonical.ts"
import {
  CommitId,
  Digest,
  KeyId,
  PositiveInt,
  PublicKey,
  Signature,
  Timestamp,
  UpdateMode,
  UpdateState,
} from "./primitives.ts"
import { fingerprintWordsOf } from "./words.ts"

export const UPDATE_PATH = "/updates/update.json"
export const bundlePath = (bundle: string): string => `/updates/${bundle}.bundle`
/** The branch that a bundle holds the commit under. */
export const UPDATE_REF = "refs/heads/update"
/** Where the owner pushes a release: a tree with `update.json` and the `bundle` it names (SPEC §5.9). */
export const RELEASE_REF = "refs/schwartz/release"

/** Which commit the owner wants the node's workers on. Signed by the release key. */
export const Update = Schema.Struct({
  kind: Schema.Literal("worker-update"),
  commit: CommitId,
  /** SHA-256 of a git bundle with the commit and its whole history, and its size in bytes. */
  bundle: Digest,
  size: PositiveInt,
  /** Orders updates: a worker takes none signed before the newest it has accepted. */
  signedAt: Timestamp,
  /** Says which key signed it. Only the key pinned on the worker is ever trusted. */
  releaseKey: PublicKey,
  signature: Signature,
})
export type Update = typeof Update.Type

/** Leaves the signature out, because one text can have several valid ones. */
export const updateIdOf = ({ signature: _, ...signed }: Update): string => digestOf(signed)

/** Twelve words, 120 bits: whoever wants a key that looks the same has years to search for one. */
export const releaseKeyWordsOf = (keyId: string): Array<string> => [
  ...fingerprintWordsOf(keyId),
  ...fingerprintWordsOf(keyId.slice(15)),
]

/** What a machine says about itself, for people to see (SPEC §6.9). */
export const UpdateStatusRequest = Schema.Struct({
  kind: Schema.Literal("update-status"),
  node: KeyId,
  machineKeyId: KeyId,
  signedAt: Timestamp,
  commit: Schema.NullOr(CommitId),
  mode: UpdateMode,
  state: UpdateState,
  signature: Signature,
})
export type UpdateStatusRequest = typeof UpdateStatusRequest.Type
