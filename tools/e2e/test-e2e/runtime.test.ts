/** M1: the llama.cpp runtime path with the stand-in server, and code graded in the sandbox. */
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { digestOf } from "@schwartz/contracts"
import { fakeCodeJobFile, fakeJobFile } from "@schwartz/contracts/fixtures"
import { installStandIn } from "@schwartz/worker-core/testing"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { type RuntimeKit, type Scenario, startScenario, waitFor } from "../src/harness.ts"
import { EXECUTIONS } from "../src/job.ts"
import {
  gradeDetails,
  jobState,
  only,
  receipts,
  tickets,
  usage,
  waitForGrades,
} from "../src/queries.ts"
import { processesMatching, sandboxContainers } from "../src/runtime.ts"

let s: Scenario
let kit: RuntimeKit
let scratch: string
let close: (() => Promise<void>) | undefined

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "schwartz-standin-"))
  kit = await installStandIn(scratch)
  // Long enough for a crashed worker to restart within it on a slow CI machine.
  ;({ scenario: s, close } = await startScenario({ kit, leaseSeconds: 15 }))
})
afterEach(async () => {
  await close?.()
  await rm(scratch, { recursive: true, force: true })
})

/** A worker's runtime processes: the server is started with weights kept under its home. */
const runtimes = (worker: { home: string }) => processesMatching(worker.home)

const accepted = (jobId: string) =>
  waitFor("the job to be accepted", async () => (await jobState(s, jobId)).state === "accepted")

describe("the llama.cpp runtime, with the stand-in server", () => {
  it("accepts and grades a job, and no runtime process outlives its worker", async () => {
    const worker = await s.addWorker("one")
    const jobId = await s.addJob("job-1")
    s.startVerifier()
    const proc = worker.start({ STAND_IN_TOKEN_MS: "40" })
    // The runtime is up while the job runs, so the check after SIGTERM means something.
    await waitFor("the runtime to start", async () => (await runtimes(worker)).length > 0)
    await accepted(jobId)
    const grades = await waitForGrades(s, EXECUTIONS)
    expect(grades.map((g) => g.score).toSorted()).toEqual([0, 0, 1, 1])
    expect((await receipts(s)).map((r) => r.verdict)).toEqual(["accepted"])

    proc.child.kill("SIGTERM")
    expect(await proc.exited).toBe(0)
    expect(await runtimes(worker)).toEqual([])
  })

  it("a worker on one build gets a job for the model once it has another address and a second build (SPEC §4.5, §5.4)", async () => {
    const worker = await s.addWorker("one")
    const before = await s.addJob("job-1")
    worker.start()
    await accepted(before)

    // The owner lists a build for another platform, and moves the download.
    await s.cli("runtime", "add", kit.modelSpec.runtimeFamily, "ab".repeat(32))
    const [digest] = kit.modelSpec.weightsDigests
    const sources = [{ digest, size: 1_234, url: "https://elsewhere.example/model.gguf" }]
    const added = await s.cli(
      ...["model", "add", await s.file("again.json", kit.modelSpec)],
      ...["--sources", await s.file("sources.json", sources)],
    )
    expect(added).toEqual({ modelSpecDigest: digestOf(kit.modelSpec) })
    const after = await s.addJob("job-2", { ...fakeJobFile, maxTokens: 32 })
    await accepted(after)

    const issued = (await tickets(s)).map((t) => t.ticket)
    expect(issued.map((t) => [t.jobId, t.runtimeBuild, t.maxTokens])).toEqual([
      [before, kit.runtimeBuild, 64],
      [after, kit.runtimeBuild, 32],
    ])
    expect((await usage(s, after)).map((r) => [r.runtimeBuild, r.tokenLimit])).toEqual([
      [kit.runtimeBuild, 32],
    ])
    expect(await s.cli("job", "show", after)).toMatchObject({ state: "accepted", reason: null })
  })

  it("a worker that crashes partway and restarts within its lease finishes under the same ticket", async () => {
    const worker = await s.addWorker("one")
    const jobId = await s.addJob("job-1")
    s.startVerifier()
    const crashing = worker.start({ CRASH_AFTER: "2", STAND_IN_TOKEN_MS: "5" })
    expect(await crashing.exited).toBe("SIGABRT")
    expect(await runtimes(worker)).toEqual([])

    const first = only(await tickets(s))
    expect(first.state).toBe("live")
    const open = await readFile(join(worker.home, "open", digestOf(first.ticket)), "utf8")
    const kept = open.split("\n").slice(1, 3)
    expect(kept.every((line) => line.startsWith("{"))).toBe(true)

    worker.start()
    await accepted(jobId)
    await waitForGrades(s, EXECUTIONS)

    const final = only(await tickets(s))
    expect(final).toMatchObject({ attempt: 1, state: "accepted" })
    expect(final.ticket.ticketId).toBe(first.ticket.ticketId)
    expect(await jobState(s, jobId)).toEqual({ state: "accepted", attempts: 1 })
    expect(await usage(s, jobId)).toHaveLength(1)
    // The two finished executions are in the sealed result as they were, so they did not run again.
    const [receipt] = await receipts(s)
    const sealed = new TextDecoder().decode(await s.resultBytes(receipt?.resultDigest ?? ""))
    expect(sealed.split("\n").slice(1, 3)).toEqual(kept)
  })

  it("a crash that outlasts the lease ends as attempt 2", async () => {
    const worker = await s.addWorker("one")
    const jobId = await s.addJob("job-1")
    s.startVerifier()
    expect(await worker.start({ CRASH_AFTER: "2" }).exited).toBe("SIGABRT")
    await waitFor(
      "the first ticket to expire",
      async () => (await tickets(s))[0]?.state === "expired",
    )

    worker.start()
    await accepted(jobId)
    await waitForGrades(s, EXECUTIONS)
    expect((await tickets(s)).map((t) => [t.attempt, t.state])).toEqual([
      [1, "expired"],
      [2, "accepted"],
    ])
    expect((await usage(s, jobId)).map((r) => [r.attempt, r.outcome])).toEqual([
      [1, "expired"],
      [2, "accepted"],
    ])
    // The expired ticket's open result is gone with it (SPEC §5.6).
    expect(await readdir(join(worker.home, "open"))).toEqual([])
  })
})

describe("code items graded in the sandbox", () => {
  it("run through the whole path and leave no sandbox container behind", async () => {
    const worker = await s.addWorker("one")
    // The stand-in repeats the word after "Repeat this word: ", so this prompt makes it answer with
    // working code. `fakeCodeJobFile` itself gets "I do not know", which must fail the tests.
    const [add, repeat] = fakeCodeJobFile.items
    if (add === undefined || repeat === undefined) throw new Error("fixture changed")
    const right = await s.addJob("code-right", {
      ...fakeCodeJobFile,
      items: [
        {
          ...add,
          input: {
            kind: "input",
            messages: [{ role: "user", content: "Repeat this word: def add(a, b): return a + b" }],
          },
        },
        repeat,
      ],
    })
    const wrong = await s.addJob("code-wrong", fakeCodeJobFile)
    const verifier = s.startVerifier()
    worker.start()
    await accepted(right)
    await accepted(wrong)
    await waitForGrades(s, 4)

    const byJob = await gradeDetails(s)
    const scores = byJob.map((g) => `${g.key}=${g.score}`).toSorted()
    // One code item passes (the stand-in wrote the function) and one fails (it knew nothing).
    expect(scores.filter((x) => x.startsWith("fake-code/add"))).toEqual([
      "fake-code/add=0",
      "fake-code/add=1",
    ])
    expect(scores.filter((x) => x.startsWith("fake-code/repeat"))).toEqual([
      "fake-code/repeat=1",
      "fake-code/repeat=1",
    ])
    const failed = byJob.find((g) => g.key === "fake-code/add" && g.score === 0)
    expect(failed?.detail).toMatch(/^syntax error/)
    expect(byJob.find((g) => g.score === 1 && g.key === "fake-code/add")?.detail).toBe(
      "all tests passed",
    )
    expect(await sandboxContainers(verifier.child.pid)).toEqual([])
  })
})
