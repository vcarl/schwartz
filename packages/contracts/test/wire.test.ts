import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { OpenApi } from "effect/http-api"
import { fakeCompletion, fakeJobFile, fakeModelSpec } from "../src/fixtures.ts"
import {
  buildRequest,
  canonicalBytes,
  decodeCanonical,
  decodeResult,
  decodeStrict,
  digestBytes,
  digestOf,
  encodeResult,
  generateKeyPair,
  type InputBlob,
  LIMITS,
  ModelSpec,
  readResult,
  SchwartzApi,
  signObject,
  Ticket,
} from "../src/index.ts"
import { JobFile } from "../src/job-file.ts"
import { digest, now, resultBody, uuid } from "./support.ts"

const coordinator = generateKeyPair()
const inputs = fakeJobFile.items.map((i) => digestOf(i.input))
const ticket = signObject(coordinator, {
  kind: "ticket",
  node: coordinator.keyId,
  ticketId: uuid,
  jobId: uuid,
  workload: "eval",
  modelSpecDigest: digest,
  runtimeBuild: digest,
  inputs,
  samples: 2,
  maxTokens: 64,
  seeds: [
    [1, 2],
    [3, 4],
  ],
  release: fakeJobFile.release,
  workerId: "0123456789ab",
  machineKeyId: digest,
  operatorId: uuid,
  requiresAttestation: "none",
  requester: "owner",
  nonce: "A".repeat(43),
  issuedAt: now,
  acceptBy: now,
  expiresAt: now,
  coordinatorKeyId: coordinator.keyId,
})

describe("strict decoding (SPEC §5.2)", () => {
  it.effect("accepts a ticket and refuses each malformed variant", () =>
    Effect.gen(function* () {
      const decode = decodeStrict(Ticket)
      expect(yield* decode(ticket)).toEqual(ticket)
      const { nonce: _, ...missing } = ticket
      const bad = {
        "unknown field": { ...ticket, purpose: "canary" },
        "missing field": missing,
        "outside requester": { ...ticket, requester: "someone" },
        "uppercase digest": { ...ticket, node: ticket.node.toUpperCase().replace(/^./, "A") },
        "digest with newline": { ...ticket, runtimeBuild: `${digest}\n` },
        "second spelling of a signature": {
          ...ticket,
          signature: `${ticket.signature.slice(0, -1)}B`,
        },
        "impossible date": { ...ticket, issuedAt: "2027-02-30T00:00:00.000Z" },
        "repeated input": { ...ticket, inputs: [digest, digest] },
        "missing seed": { ...ticket, seeds: [[1, 2], [3]] },
        "random-seed sentinel": {
          ...ticket,
          seeds: [
            [1, 2],
            [3, 2 ** 32 - 1],
          ],
        },
      }
      for (const [name, value] of Object.entries(bad))
        expect(Exit.isFailure(yield* Effect.exit(decode(value))), name).toBe(true)
    }),
  )

  it.effect("refuses blobs that are too large, not UTF-8, not JSON or not canonical", () =>
    Effect.gen(function* () {
      const decode = decodeCanonical(ModelSpec, LIMITS.blobBytes)
      const text = new TextEncoder()
      expect(yield* decode(canonicalBytes(fakeModelSpec))).toEqual(fakeModelSpec)
      const messages = yield* Effect.forEach(
        [
          new Uint8Array(LIMITS.blobBytes + 1),
          new Uint8Array([0x22, 0xff, 0x22]),
          text.encode("{"),
          text.encode("[".repeat(500_000)),
          text.encode(JSON.stringify(fakeModelSpec, null, 1)),
        ],
        (bytes) => Effect.flip(decode(bytes)).pipe(Effect.map((e) => e.message)),
      )
      expect(messages).toEqual([
        `larger than ${LIMITS.blobBytes} bytes`,
        "not UTF-8",
        "not JSON",
        "not JSON",
        "not canonical JSON",
      ])
    }),
  )
})

describe("result body (SPEC §6.2)", () => {
  const { bytes, digest: resultDigest } = encodeResult(resultBody)
  const failure = (b: Uint8Array) => Effect.flip(decodeResult(b)).pipe(Effect.map((e) => e.message))
  const lines = new TextDecoder().decode(bytes).trimEnd().split("\n")
  const encode = (s: string) => new TextEncoder().encode(s)

  it.effect("round-trips, with the digests both sides index", () =>
    Effect.gen(function* () {
      const decoded = yield* decodeResult(bytes)
      expect(decoded.header).toEqual(resultBody.header)
      expect(decoded.executions).toEqual(resultBody.executions)
      expect(decoded.digest).toBe(resultDigest)
      expect(decoded.digest).toBe(digestBytes(bytes))
      expect(decoded.executionDigests).toEqual(resultBody.executions.map(digestOf))
    }),
  )

  it.effect("keeps control characters that a model wrote", () =>
    Effect.gen(function* () {
      const [first] = resultBody.executions
      if (first === undefined) return
      const odd = { ...first, output: "a\0\n\u2028\ud800", rawOutput: "" }
      const decoded = yield* decodeResult(encodeResult({ ...resultBody, executions: [odd] }).bytes)
      expect(decoded.executions[0]?.output).toBe(odd.output)
    }),
  )

  it.effect("refuses malformed bodies", () =>
    Effect.gen(function* () {
      expect(yield* failure(new Uint8Array())).toBe("empty body")
      expect(yield* failure(bytes.subarray(0, -1))).toBe("last line has no newline")
      expect(yield* failure(encode(`${lines.join("\n")}\n\n`))).toBe("execution 2: not JSON")
      expect(yield* failure(encode(`\ufeff${lines.join("\n")}\n`))).toBe("header: not JSON")
      expect(yield* failure(encode(`${lines.join(" \n")}\n`))).toBe("header: not canonical JSON")
      const graded = lines.map((l, i) => (i === 1 ? l.replace("}", ',"score":1}') : l))
      expect(yield* failure(encode(`${graded.join("\n")}\n`))).toMatch(/^execution 0: /)
      expect(yield* failure(new Uint8Array(LIMITS.resultBytes + 1))).toMatch(/^larger than/)
    }),
  )

  it.effect(
    "stops at a body past its ticket's bounds, before parsing what it can (SPEC §5.2)",
    () =>
      Effect.gen(function* () {
        const [first] = resultBody.executions
        if (first === undefined) return
        const { length } = first.tokens.ids
        const against = (b: Uint8Array, executions: number, maxTokens: number) =>
          Effect.exit(decodeResult(b, { executions, maxTokens }))
        expect(Exit.isSuccess(yield* against(bytes, 2, 64))).toBe(true)
        expect(String(yield* against(bytes, 1, 64))).toContain("more than 1 executions")
        expect(String(yield* against(bytes, 2, length - 1))).toContain(
          `more than ${length - 1} tokens`,
        )
        const junk = encode(`${lines[0]}\n{"tokens":[${"[],".repeat(10_000)}[]]}\n`)
        expect(String(yield* against(junk, 2, 64))).toContain("too many values")
        expect(yield* failure(junk)).not.toContain("too many values")
        expect(String(yield* against(new Uint8Array(400_000), 2, 64))).toContain("larger than")

        // The bound on values must admit the densest honest execution, and text full of commas.
        const full = {
          ...first,
          output: '[,"\\'.repeat(10_000),
          tokens: {
            ids: Array(64).fill(1),
            logprobs: Array(64).fill(-1),
            top: Array(64).fill(Array(5).fill([1, -1])),
          },
        }
        const dense = encodeResult({ ...resultBody, executions: [full] }).bytes
        expect(Exit.isSuccess(yield* against(dense, 1, 64))).toBe(true)
      }),
  )

  it.effect("hands executions over one at a time, and refuses long lines and many keys", () =>
    Effect.gen(function* () {
      const bounds = { executions: 2, maxTokens: 64 }
      const seen: Array<string> = []
      const read = (b: Uint8Array) =>
        readResult(b, bounds, ({ execution, digest: d, index }) =>
          Effect.sync(() => {
            expect(execution).toEqual(resultBody.executions[index])
            seen.push(d)
          }),
        )
      expect(yield* read(bytes)).toEqual({
        header: resultBody.header,
        digest: resultDigest,
        executionCount: 2,
      })
      expect(seen).toEqual(resultBody.executions.map(digestOf))
      const line = (text: string) => encode(`${lines[0]}\n${text}\n`)
      const keyed = `{${Array.from({ length: 300 }, (_, i) => `"k${i}":0`).join(",")}}`
      expect((yield* Effect.flip(read(line(keyed)))).message).toContain("too many values")
      const long = `{"output":"${"a".repeat(100_000)}"}`
      expect((yield* Effect.flip(read(line(long)))).message).toBe("execution 0: line too long")
      // The caller's own failure stops the read.
      const stop = readResult(bytes, bounds, () => Effect.fail("enough" as const))
      expect(yield* Effect.flip(stop)).toBe("enough")
    }),
  )

  it.effect("refuses counts and timings no runtime could report", () =>
    Effect.gen(function* () {
      for (const [field, value] of [
        ["usage", { promptTokens: Number.MAX_SAFE_INTEGER }],
        ["usage", { completionTokens: LIMITS.reportedTokens + 1 }],
        ["timing", { wallTimeMs: 1e300 }],
        ["timing", { decodeTokensPerSecond: 1e300 }],
      ] as const) {
        const executions = resultBody.executions.map((e) => ({
          ...e,
          [field]: { ...e[field], ...value },
        }))
        expect(yield* failure(encodeResult({ ...resultBody, executions }).bytes)).toMatch(
          /^execution 0: /,
        )
      }
    }),
  )

  it.effect("refuses token arrays of different lengths", () =>
    Effect.gen(function* () {
      const executions = resultBody.executions.map((e) => ({
        ...e,
        tokens: { ...e.tokens, logprobs: [] },
      }))
      expect(yield* failure(encodeResult({ ...resultBody, executions }).bytes)).toMatch(/per token/)
    }),
  )
})

it.effect(
  "a model's identity is not where it runs, where it comes from or how long it answers",
  () =>
    Effect.gen(function* () {
      const decode = decodeStrict(ModelSpec)
      yield* decode(fakeModelSpec)
      const old = { runtimeBuilds: [digest], weightsSources: [], maxTokens: 64 }
      for (const [field, value] of Object.entries(old))
        expect(
          Exit.isFailure(yield* Effect.exit(decode({ ...fakeModelSpec, [field]: value }))),
          field,
        ).toBe(true)
      const { maxTokens: _, ...job } = fakeJobFile
      for (const bad of [job, { ...job, maxTokens: 0 }, { ...job, maxTokens: LIMITS.tokens + 1 }])
        expect(Exit.isFailure(yield* Effect.exit(decodeStrict(JobFile)(bad)))).toBe(true)
    }),
)

describe("request building (SPEC §5.6)", () => {
  const input: InputBlob = { kind: "input", messages: [{ role: "user", content: "hi" }] }

  it("is pinned byte for byte", () => {
    const { bytes, digest: d } = buildRequest(fakeModelSpec, input, { seed: 42, maxTokens: 64 })
    expect(new TextDecoder().decode(bytes)).toBe(
      '{"logprobs":true,"max_tokens":64,"messages":[{"content":"Answer with the answer only.","role":"system"},{"content":"hi","role":"user"}],"min_p":0,"model":"fake-model","seed":42,"stream":false,"temperature":0,"top_k":0,"top_logprobs":5,"top_p":1}',
    )
    expect(d).toBe(digestBytes(bytes))
    for (const other of [
      { seed: 43, maxTokens: 64 },
      { seed: 42, maxTokens: 65 },
    ])
      expect(buildRequest(fakeModelSpec, input, other).digest).not.toBe(d)
  })

  it.effect("fixtures decode, and the fake runtime gets one item right and one wrong", () =>
    Effect.gen(function* () {
      yield* decodeStrict(JobFile)(fakeJobFile)
      const right = fakeJobFile.items.map(
        (i) =>
          fakeCompletion(buildRequest(fakeModelSpec, i.input, { seed: 1, maxTokens: 64 }).bytes)
            .output === (i.scorer.kind === "exact-match" ? i.scorer.expected : undefined),
      )
      expect(right).toEqual([true, false])
    }),
  )
})

it("the worker API never mentions scorers, expected answers or purpose (SPEC §3.5, §6.7)", () => {
  const names = new Set<string>()
  JSON.stringify(OpenApi.fromApi(SchwartzApi), (key, value) => {
    names.add(key)
    return value
  })
  expect(names).toContain("modelSpec")
  for (const secret of ["scorer", "expected", "purpose", "supplierAccount", "requesterReference"])
    expect(names).not.toContain(secret)
})
