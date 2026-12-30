import { execFile, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { PgClient } from "@effect/sql-pg"
import { beforeAll, expect, layer, onTestFinished } from "@effect/vitest"
import { ArtifactStore, keys } from "@schwartz/artifact-store"
import {
  buildRequest,
  digestOf,
  type Execution,
  encodeResult,
  generateKeyPair,
  signObject,
  workerIdOf,
} from "@schwartz/contracts"
import {
  FAKE_RUNTIME,
  FAKE_WORKER_BUILD,
  fakeCodeJobFile,
  fakeCompletion,
  fakeJobFile,
  fakeModelSpec,
} from "@schwartz/contracts/fixtures"
import type { JobFile } from "@schwartz/contracts/job-file"
import { layerTestDatabase } from "@schwartz/db-schema/testing"
import { pullSandboxImage, scorerDigest } from "@schwartz/scorers"
import { ConfigProvider, Effect, Layer } from "effect"
import { drain, gradeNext } from "../src/grade.ts"

const endpoint = `http://127.0.0.1:${process.env["SCHWARTZ_S3_PORT"] ?? "58081"}`
const env = {
  S3_ENDPOINT: endpoint,
  S3_BUCKET: `verifier-test-${Date.now()}`,
  S3_ACCESS_KEY_ID: "schwartz",
  S3_SECRET_ACCESS_KEY: "schwartz-local",
}
const at = "2027-01-02T03:04:05.678Z"
const coordinator = generateKeyPair()
const hex = () => digestOf(randomUUID())

/** An accepted result of fakeJobFile (2 items x 2 samples) as intake would leave it. */
const seed = (
  mutate: (e: Execution, i: number) => Execution = (e) => e,
  job: JobFile = fakeJobFile,
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const store = yield* ArtifactStore
    const machineKeyId = hex()
    const workerId = workerIdOf(machineKeyId)
    const operatorId = randomUUID()
    const jobId = randomUUID()
    const ticketId = randomUUID()
    const modelSpecDigest = digestOf(fakeModelSpec)
    yield* sql`INSERT INTO operators ${sql.insert({ id: operatorId, handle: `op-${workerId}`, admittedAt: at })}`
    yield* sql`INSERT INTO workers ${sql.insert({ id: workerId, operatorId, machineKeyId, supplierAccount: "s", enrollment: sql.json({}) })}`
    yield* sql`INSERT INTO model_specs ${sql.insert({ digest: modelSpecDigest, spec: sql.json(fakeModelSpec), addedAt: at })} ON CONFLICT DO NOTHING`
    yield* sql`INSERT INTO jobs ${sql.insert({ id: jobId, requester: "owner", requesterReference: jobId, workload: "eval", purpose: "requested", modelSpecDigest, release: sql.json(job.release), requiresAttestation: "none", samples: job.samples, tokenLimit: job.maxTokens, deadline: null, serviceClass: "interruptible", state: "accepted", queuedAt: at })}`
    const inputs = job.items.map((i) => digestOf(i.input))
    for (const [position, item] of job.items.entries())
      yield* sql`INSERT INTO job_items ${sql.insert({ jobId, position, itemKey: item.key, inputDigest: inputs[position], scorer: sql.json(item.scorer) })}`
    const ticket = signObject(coordinator, {
      kind: "ticket",
      node: coordinator.keyId,
      ticketId,
      jobId,
      workload: "eval",
      modelSpecDigest,
      runtimeBuild: FAKE_RUNTIME.artifactDigest,
      inputs,
      samples: job.samples,
      maxTokens: job.maxTokens,
      seeds: inputs.map(() => Array.from({ length: job.samples }, (_, k) => k + 1)),
      release: job.release,
      workerId,
      machineKeyId,
      operatorId,
      requiresAttestation: "none",
      requester: "owner",
      nonce: "A".repeat(43),
      issuedAt: at,
      acceptBy: at,
      expiresAt: at,
      coordinatorKeyId: coordinator.keyId,
    })
    yield* sql`INSERT INTO tickets ${sql.insert({ id: ticketId, jobId, workerId, attempt: 1, digest: digestOf(ticket), ticket: sql.json(ticket), issuedAt: at, leaseExpiresAt: at, acceptedAt: at, state: "accepted", endedAt: at })}`

    // Execution digests are unique across tickets (SPEC §4.6), so each seeding draws new seeds.
    const base = Math.floor(Math.random() * 1e9)
    const executions = job.items
      .flatMap((item, i) =>
        Array.from({ length: job.samples }, (_, sample) => sample).map((sample): Execution => {
          const seed = base + sample
          const request = buildRequest(fakeModelSpec, item.input, {
            seed,
            maxTokens: job.maxTokens,
          })
          const done = fakeCompletion(request.bytes)
          return {
            inputDigest: inputs[i] as string,
            sample,
            seed,
            requestDigest: request.digest,
            ...done,
            timing: {
              timeToFirstTokenMs: 1,
              prefillTokensPerSecond: 1,
              decodeTokensPerSecond: 1,
              wallTimeMs: 1,
            },
            peakMemoryBytes: null,
          }
        }),
      )
      .map(mutate)
    const header = {
      ticketDigest: digestOf(ticket),
      jobId,
      workload: "eval" as const,
      modelSpecDigest,
      workerId,
      hardwareId: hex(),
      hardwareProfile: { chip: "fake", cpuCores: 1, memoryBytes: 1, gpus: [], os: "fake" },
      runtime: FAKE_RUNTIME,
      weightsDigests: fakeModelSpec.weightsDigests,
      chatTemplateDigest: fakeModelSpec.chatTemplateDigest,
      startedAt: at,
      finishedAt: at,
      workerBuild: FAKE_WORKER_BUILD,
    }
    const { bytes, digest } = encodeResult({ header, executions })
    yield* store.createBucket
    yield* store.put(keys.result(digest), bytes)
    const index = nextLogIndex++
    yield* sql`INSERT INTO log_entries ${sql.insert({ entry: sql.json({ index, prevHash: index === 0 ? "0".repeat(64) : hex(), hash: hex() }) })}`
    yield* sql`INSERT INTO receipts ${sql.insert({ ticketId, receipt: sql.json({ resultDigest: digest, verdict: "accepted", logIndex: index }) })}`
    for (const line of executions)
      yield* sql`INSERT INTO executions ${sql.insert({ digest: digestOf(line), ticketId, inputDigest: line.inputDigest, sample: line.sample })}`
    return { digest, ticketId }
  })

let nextLogIndex = 0

beforeAll(() => Effect.runPromise(pullSandboxImage), 600_000)

const sweep = drain(new Map(), Number.POSITIVE_INFINITY)

const grades = (ticketId: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const rows = yield* sql<{ score: number; detail: string | null; scorerDigest: string }>`
      SELECT g.score, g.detail, g.scorer_digest FROM grades g JOIN executions e ON e.digest = g.execution_digest
      WHERE e.ticket_id = ${ticketId} ORDER BY e.input_digest, e.sample`
    return rows
  })

/** For a verifier in a process of its own, on this test's database. */
const processEnv = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  const name = (yield* sql<{ name: string }>`SELECT current_database() AS name`)[0]?.name
  return {
    ...process.env,
    ...env,
    DATABASE_URL: `postgres://schwartz:schwartz@127.0.0.1:${process.env["SCHWARTZ_PG_PORT"] ?? "55432"}/${name}`,
  }
})

layer(
  Layer.mergeAll(
    layerTestDatabase,
    ArtifactStore.layer.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))),
  ),
)("verifier", (it) => {
  it.effect("grades every execution once, and a second run adds nothing", () =>
    Effect.gen(function* () {
      const { ticketId } = yield* seed()
      expect(yield* sweep).toEqual({ graded: 1, failed: 0 })
      const first = yield* grades(ticketId)
      expect(first.map((g) => g.score).sort()).toEqual([0, 0, 1, 1])
      expect(new Set(first.map((g) => g.scorerDigest)).size).toBe(2)
      expect(first.map((g) => g.scorerDigest)).toContain(
        scorerDigest(fakeJobFile.items[0]?.scorer as never),
      )
      expect(yield* sweep).toEqual({ graded: 0, failed: 0 })
      expect(yield* grades(ticketId)).toEqual(first)
    }),
  )

  it.effect("an execution with an error scores 0 whatever its output says", () =>
    Effect.gen(function* () {
      const { ticketId } = yield* seed((e, i) =>
        i === 0 ? { ...e, finishReason: "error", error: "boom" } : e,
      )
      yield* sweep
      const all = yield* grades(ticketId)
      expect(all.filter((g) => g.score === 1)).toHaveLength(1)
      expect(all.some((g) => g.detail?.startsWith("execution error"))).toBe(true)
    }),
  )

  it.effect("control characters and huge outputs in a wrong answer are escaped, not fatal", () =>
    Effect.gen(function* () {
      const { ticketId } = yield* seed((e) => ({
        ...e,
        output: `a\u0000b${"x".repeat(5_000)}`,
        rawOutput: "",
      }))
      expect(yield* sweep).toEqual({ graded: 1, failed: 0 })
      const all = yield* grades(ticketId)
      expect(all).toHaveLength(4)
      expect(all.every((g) => g.score === 0)).toBe(true)
      expect(all[0]?.detail).toContain("a\\x00b")
      expect(all.every((g) => (g.detail?.length ?? 0) <= 1_003)).toBe(true)
    }),
  )

  it.effect(
    "with Docker down a code result is set aside and the results behind it are graded",
    () =>
      Effect.gen(function* () {
        const answer = (e: Execution, i: number): Execution =>
          i === 0
            ? { ...e, output: "def add(a, b):\n    return a + b\n" }
            : { ...e, output: "tangerine" }
        // Queued first, so the verifier meets it first.
        const code = yield* seed(answer, fakeCodeJobFile)
        const plain = yield* seed()
        const saved = process.env["DOCKER_HOST"]
        process.env["DOCKER_HOST"] = "unix:///nonexistent/docker.sock"
        const failures = new Map<string, number>()
        const down = yield* drain(failures, 60_000).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (saved === undefined) delete process.env["DOCKER_HOST"]
              else process.env["DOCKER_HOST"] = saved
            }),
          ),
        )
        expect(down).toEqual({ graded: 1, failed: 1 })
        expect(yield* grades(plain.ticketId)).toHaveLength(4)
        // The exact-match item of the code job was graded as far as it could be; no wrong 0 for code.
        const partial = yield* grades(code.ticketId)
        expect(partial.every((g) => g.score === 1)).toBe(true)
        expect(failures.size).toBe(1)
        expect(yield* sweep).toEqual({ graded: 1, failed: 0 })
        expect((yield* grades(code.ticketId)).map((g) => g.score)).toEqual([1, 1])
      }),
  )

  it.effect(
    "one result of 40 infinite loops yields, and the result behind it is graded in time (SPEC §7.2)",
    () =>
      Effect.gen(function* () {
        const loops: JobFile = {
          ...fakeCodeJobFile,
          samples: 40,
          items: [
            {
              key: "loop/forever",
              input: fakeCodeJobFile.items[0]?.input as never,
              scorer: { kind: "code-exec", language: "python", testCode: "pass\n", timeoutMs: 500 },
            },
          ],
        }
        const slow = yield* seed((e) => ({ ...e, output: "while True:\n    pass\n" }), loops)
        const quick = yield* seed()
        const worked = new Map<string, number>()
        const began = Date.now()
        const first = yield* gradeNext(new Set(), worked, 5_000)
        expect(first).toMatchObject({ finished: false })
        const second = yield* gradeNext(new Set(), worked, 5_000)
        expect(second).toMatchObject({ finished: true })
        expect(yield* grades(quick.ticketId)).toHaveLength(4)
        expect(Date.now() - began).toBeLessThan(90_000)
        const partial = yield* grades(slow.ticketId)
        expect(partial.length).toBeGreaterThan(0)
        expect(partial.length).toBeLessThan(40)
        // The slow one continues later, keeping what it graded; a timeout was run twice first.
        expect(yield* drain(new Map(), Number.POSITIVE_INFINITY, 5_000, worked)).toMatchObject({
          failed: 0,
        })
        expect(yield* grades(slow.ticketId)).toHaveLength(40)
      }),
    180_000,
  )

  it.effect("re-reading graded executions does not use up the slice (SPEC §7.2)", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const { ticketId } = yield* seed()
      // Three of the four are graded already, as after an earlier slice.
      const done = yield* sql<{ digest: string }>`
        SELECT digest FROM executions WHERE ticket_id = ${ticketId} ORDER BY digest LIMIT 3`
      for (const { digest } of done)
        yield* sql`INSERT INTO grades ${sql.insert({ executionDigest: digest, scorerDigest: hex(), score: 0, detail: "earlier", gradedAt: at })}`
      // A slice that is over before it begins still has to reach the new work.
      const next = yield* gradeNext(new Set(), new Map(), 0)
      expect(next).toMatchObject({ finished: true })
      expect(yield* grades(ticketId)).toHaveLength(4)
    }),
  )

  it.effect("failed tries survive a restart, so a hostile answer cannot be retried forever", () =>
    Effect.gen(function* () {
      const suicide = (e: Execution, i: number): Execution =>
        i === 0
          ? { ...e, output: "import os, signal\nos.kill(os.getpid(), signal.SIGKILL)\n" }
          : { ...e, output: "tangerine" }
      const { ticketId } = yield* seed(suicide, fakeCodeJobFile)
      // Each drain with a new map is a fresh `run --once`.
      for (let i = 1; i < 5; i++)
        expect(yield* drain(new Map(), Number.POSITIVE_INFINITY)).toEqual({ graded: 0, failed: 1 })
      expect(yield* drain(new Map(), Number.POSITIVE_INFINITY)).toEqual({ graded: 1, failed: 0 })
      expect((yield* grades(ticketId)).some((g) => g.detail?.startsWith("scorer_error"))).toBe(true)
    }),
  )

  it.effect(
    "the sandbox's image is fetched beside the grading, which waits only where it needs it (SPEC §5.2)",
    () =>
      Effect.gen(function* () {
        // A machine without the image. `docker create` must not fetch it in the time of a grading.
        const dir = mkdtempSync(join(tmpdir(), "docker-shim-"))
        const pulling = join(dir, "pulling")
        const docker = (pull: string) =>
          writeFileSync(
            join(dir, "docker"),
            `#!/bin/sh
case "$1 $*" in
  "image "*) exit 1 ;;
  "pull "*) ${pull} ;;
  "create "*"--pull never"*) echo "No such image" >&2; exit 1 ;;
  "create "*) exec sleep 600 ;;
esac
`,
            { mode: 0o755 },
          )
        const env2 = {
          ...(yield* processEnv),
          PATH: `${dir}${delimiter}${process.env["PATH"]}`,
        }
        const main = new URL("../src/main.ts", import.meta.url).pathname
        const verifier = (...args: Array<string>) => {
          const child = spawn(process.execPath, [main, "run", ...args], { env: env2 })
          onTestFinished(() => void child.kill("SIGTERM"))
          const said = { text: "" }
          child.stderr.on("data", (d: Buffer) => {
            said.text += d
          })
          return { child, said, ended: new Promise((r) => child.once("close", r)) }
        }
        const code = yield* seed(undefined, fakeCodeJobFile)
        const plain = yield* seed()

        // While the pull goes on, and a stop ends both.
        docker(`echo $$ > '${pulling}'; exec sleep 600`)
        const running = verifier()
        yield* Effect.promise(() =>
          expect.poll(() => existsSync(pulling), { timeout: 30_000 }).toBe(true),
        )
        while ((yield* grades(plain.ticketId)).length < 4)
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 50)))
        const pid = Number(readFileSync(pulling, "utf8"))
        const isAlive = () => {
          try {
            return process.kill(pid, 0)
          } catch {
            return false
          }
        }
        expect(isAlive()).toBe(true)
        running.child.kill("SIGTERM")
        yield* Effect.promise(() => running.ended)
        yield* Effect.promise(() => expect.poll(isAlive, { timeout: 10_000 }).toBe(false))

        // A pull that fails is said in one line, and the grading goes on.
        const later = yield* seed()
        docker('echo "no such host" >&2; exit 1')
        const once = verifier("--once")
        expect(yield* Effect.promise(() => once.ended)).toBe(1)
        expect(once.said.text.split("\n").filter((l) => l.includes("no such host"))).toEqual([
          "the sandbox's image could not be fetched, so answers that are code wait: no such host",
        ])
        expect(yield* grades(later.ticketId)).toHaveLength(4)
        // For the tests after this one, which have the image.
        expect(yield* sweep).toEqual({ graded: 1, failed: 0 })
        expect(yield* grades(code.ticketId)).not.toEqual([])
      }),
  )

  it.effect("a damaged result is skipped, the next one is graded, and the process says so", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore
      // Queued first, so it is the one the verifier meets first.
      const bad = yield* seed()
      const good = yield* seed()
      const original = yield* store.get(keys.result(bad.digest), 1_000_000)
      yield* store.put(keys.result(bad.digest), new TextEncoder().encode("tampered\n"))
      expect(yield* sweep).toEqual({ graded: 1, failed: 1 })
      expect(yield* grades(bad.ticketId)).toEqual([])
      expect(yield* grades(good.ticketId)).toHaveLength(4)

      const env2 = yield* processEnv
      const run = () =>
        Effect.promise(
          () =>
            new Promise<{ code: number; out: string }>((resolve) =>
              execFile(
                "node",
                [new URL("../src/main.ts", import.meta.url).pathname, "run", "--once"],
                { env: env2 },
                (e, out) => resolve({ code: typeof e?.code === "number" ? e.code : 0, out }),
              ),
            ),
        )
      expect(yield* run()).toEqual({ code: 1, out: '{"graded":0,"failed":1}\n' })
      yield* store.put(keys.result(bad.digest), original)
      expect(yield* run()).toEqual({ code: 0, out: '{"graded":1,"failed":0}\n' })
      expect(yield* grades(bad.ticketId)).toHaveLength(4)
    }),
  )
})
