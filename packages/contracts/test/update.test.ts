import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  decodeStrict,
  keyIdOf,
  releaseKeyWordsOf,
  Update,
  UpdateStatusRequest,
  updateIdOf,
  verifyObject,
} from "../src/index.ts"

/**
 * Signed once, with a key that no longer exists. Never change these to make a test pass: machines out
 * there read this very format to find the version that replaces them (SPEC §6.9).
 */
const SIGNED = {
  kind: "worker-update",
  commit: "c".repeat(40),
  bundle: "b".repeat(64),
  size: 12345,
  signedAt: "2027-01-01T00:00:00.000Z",
  releaseKey:
    "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEOhCeeo9-HEcwOMSuNiUDLfFcpgT7ez7lUZvQlloNjROWRbiUzLpAxDaxjMrciuiYSN0Mdx0HZTveRSbpNC4JAA",
  signature:
    "iTJYbuuzdGRIE3NHUWEnS8E4fSSD5zKM5NtOhJAORcyOl5FHYdHV4Zb64fJDupat3F5OhLZ21TnytQ_zaX5GDg",
}

describe("an update (SPEC §6.9)", () => {
  it.effect("is still read and verified as it was first written", () =>
    Effect.gen(function* () {
      const update = yield* decodeStrict(Update)(SIGNED)
      expect(verifyObject(SIGNED.releaseKey, update)).toBe(true)
      expect(updateIdOf(update)).toBe(
        "91d935da50e37c213cef70629ab8be9cf6ce5435485a250a89f30f3452f4665d",
      )
      expect(verifyObject(SIGNED.releaseKey, { ...update, size: 12346 })).toBe(false)
    }),
  )

  it("has an id that a second signature does not change", () => {
    const update = SIGNED as Update
    expect(updateIdOf({ ...update, signature: "x" })).toBe(updateIdOf(update))
    expect(updateIdOf({ ...update, signedAt: "2027-01-01T00:00:00.001Z" })).not.toBe(
      updateIdOf(update),
    )
  })

  it("has a key with twelve words, all of which count", () => {
    const words = releaseKeyWordsOf(keyIdOf(SIGNED.releaseKey))
    expect(words).toHaveLength(12)
    const other = releaseKeyWordsOf(`${"0".repeat(29)}1${"0".repeat(34)}`)
    expect(other.slice(0, 11)).toEqual(Array(11).fill(other[0]))
    expect(other[11]).not.toBe(other[0])
  })

  it.effect("a status is still read as it was first written", () =>
    decodeStrict(UpdateStatusRequest)({
      kind: "update-status",
      node: "a".repeat(64),
      machineKeyId: "b".repeat(64),
      signedAt: "2027-01-01T00:00:00.000Z",
      commit: null,
      mode: "approve",
      state: "waiting",
      signature: SIGNED.signature,
    }),
  )
})
