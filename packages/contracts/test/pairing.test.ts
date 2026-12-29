import { readFileSync } from "node:fs"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { OpenApi } from "effect/http-api"
import { ConsoleApi } from "../src/console.ts"
import { FAKE_WORKER_BUILD, fakeModelSpec } from "../src/fixtures.ts"
import {
  decodeStrict,
  digestOf,
  EnrollmentRecord,
  EnrollmentRequest,
  enrollArguments,
  fingerprintWordsOf,
  generateKeyPair,
  HardwareProfile,
  hardwareIdOf,
  SourcedModel,
  signObject,
  sortedGpus,
  WORDS,
  workerIdOf,
} from "../src/index.ts"
import { digest, hardwareProfile, now } from "./support.ts"

const pair = generateKeyPair()
const machine = {
  machinePublicKey: pair.publicKey,
  machineKeyId: pair.keyId,
  platform: "linux",
  hardwareProfile,
  hardwareId: hardwareIdOf(hardwareProfile),
  hardwareClass: "test",
  workerBuild: FAKE_WORKER_BUILD,
}
const token = `${"A".repeat(21)}Q`

const fails = (effect: Effect.Effect<unknown, unknown>) =>
  Effect.map(Effect.exit(effect), Exit.isFailure)

describe("the six words (SPEC §4.3)", () => {
  it("never change, since records keep them", () => {
    expect(new Set(WORDS).size).toBe(1_024)
    expect(digestOf(WORDS)).toBe("be3f59b898f5d8039f31097b1c6143a766e1d8f4ea3bcc0ae7fb8fcfbc2d3547")
  })

  it("spell the first 60 bits of the key id, and nothing after them", () => {
    expect(fingerprintWordsOf("0".repeat(64))).toEqual(Array(6).fill(WORDS[0]))
    // Ten-bit groups 1, 2, 3, 4, 5 and 1023, then a tail that does not count.
    const bits = [1, 2, 3, 4, 5, 1023].map((n) => n.toString(2).padStart(10, "0")).join("")
    const hex = BigInt(`0b${bits}`).toString(16).padStart(15, "0")
    const words = [1, 2, 3, 4, 5, 1023].map((n) => WORDS[n])
    expect(fingerprintWordsOf(hex + "0".repeat(49))).toEqual(words)
    expect(fingerprintWordsOf(hex + "f".repeat(49))).toEqual(words)
  })
})

describe("enrollment (SPEC §6.4)", () => {
  it.effect("takes a request with a token or null, and no other spelling of one", () =>
    Effect.gen(function* () {
      const decode = decodeStrict(EnrollmentRequest)
      const request = (token: unknown) =>
        signObject(pair, {
          kind: "enrollment-request",
          node: digest,
          token,
          ...machine,
          signedAt: now,
        })
      yield* decode(request(token))
      yield* decode(request(null))
      for (const bad of [undefined, "", `${token}A`, `${"A".repeat(21)}B`, `${token}\n`])
        expect(yield* fails(decode(request(bad))), String(bad)).toBe(true)
    }),
  )

  it.effect("keeps only the words of the enrolled key", () =>
    Effect.gen(function* () {
      const decode = decodeStrict(EnrollmentRecord)
      const record = (fingerprintWords: ReadonlyArray<string>) =>
        signObject(pair, {
          kind: "enrollment",
          workerId: workerIdOf(pair.keyId),
          operatorHandle: "alice",
          ...machine,
          attestation: { tier: "none" },
          fingerprintWords,
          calibration: null,
          operatorApproval: digest,
          enrolledAt: now,
          coordinatorKeyId: digest,
        })
      yield* decode(record(fingerprintWordsOf(pair.keyId)))
      expect(yield* fails(decode(record(fingerprintWordsOf(digest))))).toBe(true)
    }),
  )

  it.effect("lists GPUs in one order, so equal hardware has an equal id", () =>
    Effect.gen(function* () {
      const decode = decodeStrict(HardwareProfile)
      const gpu = (model: string, memoryBytes: number) => ({ model, memoryBytes })
      const gpus = [gpu("GPU B", 1), gpu("GPU A", 2), gpu("GPU B", 1), gpu("GPU A", 1)]
      const sorted = sortedGpus(gpus)
      expect(sorted).toEqual([gpu("GPU A", 1), gpu("GPU A", 2), gpu("GPU B", 1), gpu("GPU B", 1)])
      expect(sortedGpus(gpus.toReversed())).toEqual(sorted)
      yield* decode({ ...hardwareProfile, gpus: sorted })
      expect(yield* fails(decode({ ...hardwareProfile, gpus }))).toBe(true)
      const many = Array(17).fill(gpu("GPU", 1))
      expect(yield* fails(decode({ ...hardwareProfile, gpus: many }))).toBe(true)
    }),
  )

  it("joins each argument to its value, since a token may start with a dash", () => {
    expect(
      enrollArguments({
        coordinatorUrl: "https://example.org",
        coordinatorPublicKey: "MFkw",
        token: "-A",
        releaseKey: null,
      }),
    ).toBe("enroll --coordinator=https://example.org --coordinator-key=MFkw --token=-A")
  })
})

it.effect("a model has at most one HTTPS source per weights file (SPEC §5.4)", () =>
  Effect.gen(function* () {
    const decode = decodeStrict(SourcedModel)
    const source = {
      digest: fakeModelSpec.weightsDigests[0],
      size: 1,
      url: "https://example.org/model.gguf",
    }
    const spec = (...weightsSources: ReadonlyArray<object>) => ({
      modelSpec: fakeModelSpec,
      weightsSources,
    })
    yield* decode(spec(source))
    const bad = {
      "plain HTTP": spec({ ...source, url: "http://example.org/model.gguf" }),
      credentials: spec({ ...source, url: "https://user:secret@example.org/model.gguf" }),
      "not a URL": spec({ ...source, url: "https://" }),
      "other weights": spec({ ...source, digest }),
      "two sources": spec(source, { ...source, url: "https://example.com/model.gguf" }),
    }
    for (const [name, value] of Object.entries(bad))
      expect(yield* fails(decode(value)), name).toBe(true)
  }),
)

describe("the console API", () => {
  it("loads in a browser", () => {
    const seen = new Set<string>()
    const visit = (file: string) => {
      if (seen.has(file)) return
      seen.add(file)
      const source = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8")
      for (const [, from = ""] of source.matchAll(/\bfrom "([^"]+)"/g)) {
        expect(from, file).not.toMatch(/^node:/)
        if (from.startsWith("./")) visit(from.slice(2))
      }
    }
    visit("console.ts")
    expect(seen).toContain("primitives.ts")
  })

  it("asks for a session everywhere but at the door, and has an OpenAPI document", () => {
    const open = Object.entries(OpenApi.fromApi(ConsoleApi).paths).flatMap(([path, item]) =>
      [item.get, item.post].some((o) => o !== undefined && (o.security ?? []).length === 0)
        ? [path]
        : [],
    )
    expect(open.sort()).toEqual([
      "/v1/console/sign-in",
      "/v1/console/sign-in/options",
      "/v1/console/sign-out",
      "/v1/console/sign-up",
      "/v1/console/sign-up/options",
    ])
  })
})
