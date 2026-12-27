import { generateKeyPairSync } from "node:crypto"
import { describe, expect, it } from "vitest"
import {
  canonicalJson,
  exportPrivateKey,
  generateKeyPair,
  importPrivateKey,
  keyIdOf,
  nextLogEntry,
  signObject,
  verifyLogChain,
  verifyObject,
} from "../src/index.ts"
import { now } from "./support.ts"

describe("canonical JSON (SPEC §6)", () => {
  it("sorts keys, drops undefined, writes no whitespace", () => {
    expect(canonicalJson({ b: [1, { d: null, c: "é" }], a: undefined, B: -0 })).toBe(
      '{"B":0,"b":[1,{"c":"é","d":null}]}',
    )
  })

  it("refuses what JSON would silently change", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 1n, [undefined], () => 1])
      expect(() => canonicalJson({ bad })).toThrow(TypeError)
  })
})

describe("signatures (SPEC §6)", () => {
  const pair = generateKeyPair()
  const signed = signObject(pair, { kind: "test", n: 1, nested: { b: 1, a: 2 } })

  it("verifies whatever the key order, and only with the signing key", () => {
    const { signature, ...body } = signed
    const reordered = { signature, nested: { a: 2, b: 1 }, n: 1, kind: "test" }
    expect(signature).toHaveLength(86)
    expect(verifyObject(pair.publicKey, { ...body, signature })).toBe(true)
    expect(verifyObject(pair.publicKey, reordered)).toBe(true)
    expect(verifyObject(generateKeyPair().publicKey, signed)).toBe(false)
  })

  it("refuses a changed, added or removed field", () => {
    expect(verifyObject(pair.publicKey, { ...signed, n: 2 })).toBe(false)
    expect(verifyObject(pair.publicKey, { ...signed, extra: 1 } as typeof signed)).toBe(false)
    const { n: _, ...short } = signed
    expect(verifyObject(pair.publicKey, short)).toBe(false)
  })

  it("returns false for a malformed or non-P-256 key instead of throwing", () => {
    const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" })
    expect(verifyObject("AAAA", signed)).toBe(false)
    expect(
      verifyObject(
        p384.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
        signed,
      ),
    ).toBe(false)
    expect(() =>
      importPrivateKey(p384.privateKey.export({ type: "pkcs8", format: "pem" }).toString()),
    ).toThrow("P-256")
  })

  it("round-trips a private key through PEM", () => {
    const again = importPrivateKey(exportPrivateKey(pair))
    expect(again.keyId).toBe(pair.keyId)
    expect(again.keyId).toBe(keyIdOf(pair.publicKey))
    expect(verifyObject(pair.publicKey, signObject(again, { a: 1 }))).toBe(true)
  })
})

describe("transparency log (SPEC §6.6)", () => {
  it("chains entries, and any rewrite, gap or reorder breaks the chain", () => {
    const first = nextLogEntry(null, { type: "operator-admitted", payload: { handle: "ada" } }, now)
    const second = nextLogEntry(
      first,
      { type: "runtime-build-added", payload: { digest: "ab".repeat(32) } },
      now,
    )
    expect(verifyLogChain([first, second])).toBe(true)
    expect(verifyLogChain([second])).toBe(false)
    expect(verifyLogChain([second, first])).toBe(false)
    const rewritten = { ...first, payload: { handle: "eve" } } as typeof first
    expect(verifyLogChain([rewritten, second])).toBe(false)
  })
})
