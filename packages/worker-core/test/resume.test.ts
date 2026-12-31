import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { decodeResult, digestOf } from "@schwartz/contracts"
import { Effect, Layer, Logger, References } from "effect"
import { afterEach, expect, it, vi } from "vitest"
import { fakeRuntimeLayer, maxBodySize, Runtime, runOnce, type WorkerConfig } from "../src/index.ts"
import { makeStub, type Options } from "./stub.ts"

afterEach(() => vi.restoreAllMocks())

/** A stub, and runs against it that share its WORKER_HOME and count what the runtime executed. */
const setUp = (options: Options = {}) => {
  const stub = makeStub(options)
  let executed = 0
  /** What the log says of tickets that go on. */
  const resumed: Array<unknown> = []
  const capture = Logger.layer([
    Logger.make(({ message, fiber }) => {
      if ([message].flat().includes("resuming a ticket"))
        resumed.push(fiber.getRef(References.CurrentLogAnnotations))
    }),
  ])
  const runtime = Layer.effect(Runtime)(
    Effect.gen(function* () {
      const base = yield* Runtime
      return {
        ...base,
        complete: (request: Uint8Array, maxTokens: number) => {
          executed += 1
          return base.complete(request, maxTokens)
        },
      }
    }),
  ).pipe(Layer.provide(fakeRuntimeLayer({ delayMs: 0 })))
  const go = async (config: Partial<WorkerConfig> = {}) => {
    executed = 0
    resumed.length = 0
    const outcome = await Effect.runPromise(
      runOnce({ ...stub.config, ...config }).pipe(
        Effect.provide(runtime),
        Effect.provide(stub.client),
        Effect.provide(capture),
        maxBodySize,
      ),
    )
    return { outcome, executed, resumed: [...resumed] }
  }
  /** Runs until the process would abort after `n` executions. A defect runs no release. */
  const crash = async (n: number) => {
    vi.spyOn(process, "abort").mockImplementation(() => {
      throw new Error("aborted")
    })
    await expect(go({ crashAfter: n })).rejects.toThrow("aborted")
  }
  const open = join(stub.config.home, "open")
  return { stub, go, crash, open, file: join(open, digestOf(stub.ticket)) }
}

const uploaded = (stub: ReturnType<typeof makeStub>) => [...stub.uploads.values()].at(-1)

it("resumes a ticket after a crash, keeps whole executions and drops a torn line (SPEC §5.6)", async () => {
  const { stub, go, crash, file } = setUp()
  await crash(2)
  expect(stub.kinds()).not.toContain("release")
  const kept = readFileSync(file, "utf8").split("\n").slice(1, 3)
  appendFileSync(file, '{"error":null,"finishRea')

  const { outcome, executed, resumed } = await go()
  expect(outcome).toMatchObject({ outcome: "receipt" })
  expect(executed).toBe(2)
  expect(resumed).toEqual([{ ticketId: stub.ticket.ticketId, answers: 2, of: 4 }])
  const bytes = uploaded(stub) ?? new Uint8Array()
  expect(new TextDecoder().decode(bytes).split("\n").slice(1, 3)).toEqual(kept)
  const result = await Effect.runPromise(decodeResult(bytes))
  expect(result.executions.map((e) => e.seed)).toEqual([1, 2, 3, 4])
  expect(existsSync(file)).toBe(false)
})

it("runs again what it cannot match to the ticket (SPEC §5.6)", async () => {
  const { go, crash, file } = setUp()
  await crash(2)
  const [start, first, second] = readFileSync(file, "utf8").split("\n")
  writeFileSync(file, `${start}\n${second}\n${first}\n`)
  expect(await go()).toMatchObject({ outcome: { outcome: "receipt" }, executed: 4 })
})

it("uploads the same bytes again after a crash between sealing and the receipt (SPEC §5.6)", async () => {
  const { stub, go, open, file } = setUp()
  expect((await go()).resumed).toEqual([])
  const sealed = uploaded(stub) ?? new Uint8Array()
  stub.uploads.clear()
  mkdirSync(open, { recursive: true })
  writeFileSync(file, sealed)

  const { outcome, executed, resumed } = await go()
  expect(outcome).toMatchObject({ outcome: "receipt" })
  expect(executed).toBe(0)
  expect(resumed).toEqual([{ ticketId: stub.ticket.ticketId, answers: 4, of: 4 }])
  expect(Buffer.from(uploaded(stub) ?? []).equals(Buffer.from(sealed))).toBe(true)
})

it("resumes past the ticket's accept-by time through a failed heartbeat (SPEC §4.6)", async () => {
  const { stub, go, crash } = setUp({
    tamper: (t) => ({ ...t, acceptBy: new Date(Date.now() - 1_000).toISOString() }),
  })
  await crash(1)
  stub.fail("heartbeat", 1)
  expect(await go()).toMatchObject({ outcome: { outcome: "receipt" }, executed: 3 })
})

it("discards an open result once its ticket is no longer live (SPEC §5.6)", async () => {
  let idle = false
  const { stub, go, crash, open } = setUp({ idle: () => idle })
  await crash(1)
  idle = true
  stub.fail("poll", 1) // an unanswered poll proves nothing; the answer to the next one does
  expect((await go()).outcome).toBeNull()
  expect(readdirSync(open)).toEqual([])
})
