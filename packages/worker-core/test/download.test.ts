import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statfsSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { digestBytes, type ModelSpec } from "@schwartz/contracts"
import { fakeModelSpec } from "@schwartz/contracts/fixtures"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "vitest"
import { keepWeights } from "../src/download.ts"
import {
  downloadWeights,
  dropModelSpec,
  fakeRuntimeLayer,
  makeNetwork,
  maxBodySize,
  missingWeights,
  offeredModels,
  pick,
  pullWeights,
  runForever,
  saveModelSpec,
  sizeOf,
} from "../src/index.ts"
import type { Offer } from "../src/models.ts"
import { makeStub } from "./stub.ts"

const FILE = Buffer.from(Array.from({ length: 5_000 }, (_, i) => i % 251))
const digest = digestBytes(FILE)
const source = { digest, size: FILE.length, url: "https://weights.example/m.gguf" }

interface Host {
  /** Bytes sent before the connection breaks, per request in turn; then all of them. */
  readonly breaks?: Array<number>
  /** The first answer stops before its end, until the reader gives up. */
  readonly hangs?: boolean
  readonly file?: Buffer
  readonly ignoresRange?: boolean
  readonly redirect?: string
  readonly status?: number
}

/** A download host, seen through `fetch`. */
const setUp = (host: Host = {}) => {
  const home = mkdtempSync(join(tmpdir(), "download-test-"))
  const asked: Array<{ readonly url: string; readonly range: string | null }> = []
  const breaks = [...(host.breaks ?? [])]
  const file = host.file ?? FILE
  const fetch = (async (input: URL, init: RequestInit) => {
    const range = new Headers(init.headers).get("range")
    asked.push({ url: String(input), range })
    if (host.redirect !== undefined && asked.length === 1)
      return new Response(null, { status: 302, headers: { location: host.redirect } })
    if (host.status !== undefined) return new Response(null, { status: host.status })
    const from = host.ignoresRange ? 0 : Number(/^bytes=(\d+)-$/.exec(range ?? "")?.[1] ?? 0)
    const cut = breaks.shift()
    const end = cut === undefined ? file.length : from + cut
    let at = from
    // Asked for one piece at a time, so that the line drops only once the reader has all that was sent.
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          init.signal?.throwIfAborted()
          if (at < end) {
            controller.enqueue(file.subarray(at, Math.min(at + 1_000, end)))
            at += 1_000
            return
          }
          if (host.hangs && asked.length === 1)
            await new Promise((_resolve, reject) => {
              init.signal?.addEventListener("abort", () => reject(init.signal?.reason))
            })
          if (cut === undefined) controller.close()
          else controller.error(new TypeError("terminated"))
        },
      },
      { highWaterMark: 0 },
    )
    return new Response(body, {
      status: from > 0 ? 206 : 200,
      headers:
        from > 0 ? { "content-range": `bytes ${from}-${file.length - 1}/${file.length}` } : {},
    })
  }) as unknown as typeof globalThis.fetch
  const said: Array<string> = []
  const options = { home, say: (t: string) => void said.push(t), fetch, retryMs: 1 }
  const go = () => downloadWeights(source, { ...options, signal: new AbortController().signal })
  return { home, asked, options, go, said, path: join(home, "weights", digest) }
}

it("downloads, resumes with a range after a broken connection, and checks the digest (SPEC §5.4)", async () => {
  const { go, asked, path } = setUp({ breaks: [2_000, 1_000] })
  await go()
  expect(asked.map((a) => a.range)).toEqual([null, "bytes=2000-", "bytes=3000-"])
  expect(readFileSync(path).equals(FILE)).toBe(true)
})

it("starts over when the source ignores ranges", async () => {
  const { go, path } = setUp({ breaks: [2_000], ignoresRange: true })
  await go()
  expect(readFileSync(path).equals(FILE)).toBe(true)
})

it("follows a redirect only to HTTPS", async () => {
  const ok = setUp({ redirect: "https://cdn.example/x?sig=1" })
  await ok.go()
  expect(ok.asked[1]?.url).toBe("https://cdn.example/x?sig=1")
  const plain = setUp({ redirect: "http://cdn.example/x" })
  await expect(plain.go()).rejects.toThrow(/cdn.example is not HTTPS/)
  expect(plain.asked).toHaveLength(1)
})

it("does not download from inside the operator's network, at any hop (SPEC §5.2)", async () => {
  const { fetch } = makeNetwork({
    allowHttp: true,
    lookup: ((_n: string, _o: unknown, done: (e: null, a: Array<object>) => void) =>
      done(null, [{ address: "192.168.1.1", family: 4 }])) as never,
  })
  const direct = setUp()
  const signal = new AbortController().signal
  await expect(downloadWeights(source, { ...direct.options, fetch, signal })).rejects.toThrow(
    /weights.example is not on the public internet/,
  )
  // The first host is fine and points inside.
  const hop = setUp({ redirect: "https://router.example/x" })
  const mixed = ((input: URL, init: RequestInit) =>
    (input.host === "router.example" ? fetch : hop.options.fetch)(input, init)) as typeof fetch
  await expect(downloadWeights(source, { ...hop.options, fetch: mixed, signal })).rejects.toThrow(
    /router.example is not on the public internet/,
  )
})

it("stops waiting for the next try at once when aborted", async () => {
  const { options } = setUp({ status: 503 })
  const stop = new AbortController()
  // It says so just before it waits, for longer than this test may take.
  const say = (text: string) => {
    if (text.includes("trying again")) setImmediate(() => stop.abort())
  }
  await expect(
    downloadWeights(source, { ...options, say, retryMs: 60_000, signal: stop.signal }),
  ).rejects.toThrow("aborted")
})

it("keeps nothing that is too long or does not match its digest", async () => {
  const long = setUp({ file: Buffer.concat([FILE, FILE]) })
  await expect(long.go()).rejects.toThrow(/more than the size/)
  const other = setUp({ file: Buffer.alloc(FILE.length) })
  await expect(other.go()).rejects.toThrow(/does not match its digest/)
  for (const { home } of [long, other]) expect(readdirSync(join(home, "weights"))).toEqual([])

  // A damaged part from an earlier run is thrown away and fetched again.
  const damaged = setUp()
  mkdirSync(join(damaged.home, "weights"))
  writeFileSync(`${damaged.path}.part`, Buffer.alloc(1_000))
  await damaged.go()
  expect(readFileSync(damaged.path).equals(FILE)).toBe(true)
})

it("checks the free space first, and does not insist on a refused file", async () => {
  const { home, options } = setUp()
  const { bavail, bsize } = statfsSync(home)
  const huge = { ...source, size: bavail * bsize }
  await expect(
    downloadWeights(huge, { ...options, signal: new AbortController().signal }),
  ).rejects.toThrow(/not enough disk space/)
  const gated = setUp({ status: 403 })
  await expect(gated.go()).rejects.toThrow(/refused with HTTP 403/)
  expect(gated.asked).toHaveLength(1)
})

const spec: ModelSpec = { ...fakeModelSpec, weightsDigests: [digest] }

it("finds what chosen models miss, downloads one at a time, and stops when interrupted", async () => {
  const { home, options, path, asked } = setUp({ hangs: true })
  expect(missingWeights(home).size).toBe(0)
  const chosen = saveModelSpec(home, spec, [source])
  expect([...missingWeights(home).values()]).toEqual([source])
  await Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* Effect.forkChild(pullWeights([source], options))
      while (asked.length === 0) yield* Effect.sleep(1)
      yield* Effect.exit(pullWeights([source], options)).pipe(
        Effect.map((e) => expect(String(e)).toContain("already downloading")),
      )
      yield* Fiber.interrupt(first)
      expect(existsSync(path)).toBe(false)
      const kept = yield* Effect.forkChild(
        keepWeights({ ...options, runtimeFamily: spec.runtimeFamily }),
      )
      while (!existsSync(path)) yield* Effect.sleep(10)
      yield* Fiber.interrupt(kept)
    }),
  )
  expect(asked.length).toBeLessThanOrEqual(2)

  // Weights go with the last model that needs them.
  const other = saveModelSpec(home, { ...spec, name: "other" })
  dropModelSpec(home, chosen)
  expect(existsSync(path)).toBe(true)
  dropModelSpec(home, other)
  expect(existsSync(path)).toBe(false)
})

it("tries a corrected source at once, and a failed one only after its pause (SPEC §5.4)", async () => {
  const { home, options, asked } = setUp({ status: 404 })
  const bad = { ...source, url: "https://gone.example/m.gguf" }
  saveModelSpec(home, spec, [bad])
  // The files are real, so their turns pass outside the test clock.
  const minute = TestClock.adjust("1 minute").pipe(
    Effect.andThen(Effect.promise(() => new Promise((r) => setTimeout(r, 50)))),
  )
  const hosts = () => asked.map((a) => new URL(a.url).host)
  /** Lets minutes pass until this many requests were made, and two more for one too many. */
  const requests = (count: number) =>
    minute.pipe(
      Effect.repeat({ until: () => asked.length >= count }),
      Effect.andThen(minute),
      Effect.andThen(minute),
    )
  await Effect.runPromise(
    Effect.gen(function* () {
      const kept = yield* Effect.forkChild(
        keepWeights({ ...options, runtimeFamily: spec.runtimeFamily }),
      )
      yield* requests(1)
      expect(hosts()).toEqual(["gone.example"])
      // Another address, then the same address with another size.
      saveModelSpec(home, spec, [source])
      yield* requests(2)
      expect(hosts()).toEqual(["gone.example", "weights.example"])
      saveModelSpec(home, spec, [{ ...source, size: source.size + 1 }])
      yield* requests(3)
      expect(hosts()).toEqual(["gone.example", "weights.example", "weights.example"])
      yield* Fiber.interrupt(kept)
    }).pipe(Effect.provide(TestClock.layer())),
  )
})

it("lists the node's models and picks one by name or digest (SPEC §6.8)", async () => {
  const stub = makeStub({ models: () => [{ modelSpec: spec, weightsSources: [source] }] })
  const offers = await Effect.runPromise(
    offeredModels(stub.config.machine, stub.config.coordinatorUrl, "ab".repeat(32)).pipe(
      Effect.provide(stub.client),
    ),
  )
  const [only] = offers
  expect(only).toMatchObject({ downloadBytes: source.size, withoutSource: 0 })
  const half = { ...only, downloadBytes: 3 * 2 ** 30, withoutSource: 1 } as Offer
  expect(sizeOf(half)).toBe("3.0 GiB + 1 file without a download")
  expect(sizeOf({ ...half, downloadBytes: 0, withoutSource: 2 })).toBe("2 files without a download")
  expect(pick(offers, "fake-model")).toBe(only)
  expect(pick(offers, only?.digest.slice(0, 8) ?? "")).toBe(only)
  expect(() => pick(offers, "zzz")).toThrow(/no model is called/)
  expect(() => pick([...offers, { digest: "00", name: "fake-model" }], "fake-model")).toThrow(
    /several models/,
  )
})

it("pauses downloads while a ticket is held (SPEC §5.4)", async () => {
  const downloads: Array<AbortSignal> = []
  const fetch = ((url: URL, { signal }: { signal: AbortSignal }) => {
    if (url.pathname.startsWith("/updates/"))
      return Promise.resolve(new Response(null, { status: 404 }))
    downloads.push(signal)
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason))
    })
  }) as unknown as typeof globalThis.fetch
  // Nothing until a download has started; then a ticket.
  const stub = makeStub({ idle: () => downloads.length === 0 })
  saveModelSpec(stub.config.home, spec, [source])
  await Effect.runPromise(
    Effect.gen(function* () {
      const daemon = yield* Effect.forkChild(
        runForever({ ...stub.config, fetch, pollSeconds: 0.2 }).pipe(
          Effect.provide(fakeRuntimeLayer({ delayMs: 100 })),
          Effect.provide(stub.client),
          maxBodySize,
        ),
      )
      while (!stub.kinds().includes("heartbeat")) yield* Effect.sleep(20)
      expect(downloads).toHaveLength(1)
      expect(downloads[0]?.aborted).toBe(true)
      // For as long as the job runs.
      while (!stub.kinds().includes("upload")) {
        expect(downloads).toHaveLength(1)
        yield* Effect.sleep(20)
      }
      yield* Fiber.interrupt(daemon)
    }),
  )
})
