/**
 * The first real run (M1): one job of three items x two samples on a real llama.cpp build and GGUF,
 * through real coordinator, worker and verifier processes. The worker is crashed after two
 * executions and restarted; the same ticket must finish it. A wrong answer is not a failure.
 * Nothing here starts a model unless `SCHWARTZ_ALLOW_MODEL_RUN=1`, nor beside another model unless the owner agreed.
 */
import { execFile } from "node:child_process"
import { basename, resolve } from "node:path"
import { promisify } from "node:util"
import { decodeResult, type InputBlob, type ModelSpec } from "@schwartz/contracts"
import { fakeJobFile } from "@schwartz/contracts/fixtures"
import type { JobFile } from "@schwartz/contracts/job-file"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { ROOT, type RuntimeKit, startScenario, waitFor } from "./harness.ts"
import { gradeDetails, jobState, only, receipts, tickets, usage } from "./queries.ts"
import { processesMatching } from "./runtime.ts"

const run = promisify(execFile)

/**
 * Why the run must not start, or undefined. `processList` is `ps -axo pid=,command=`. The oMLX
 * server is refused whenever it runs: whether it holds a model needs its API key.
 * `SCHWARTZ_RUN_BESIDE_OTHERS=1` skips that check, once the owner has agreed to share the machine.
 */
export const refusal = (
  env: Readonly<Record<string, string | undefined>>,
  processList: ReadonlyArray<string>,
): string | undefined => {
  if (env["SCHWARTZ_ALLOW_MODEL_RUN"] !== "1")
    return "refusing to run a model: set SCHWARTZ_ALLOW_MODEL_RUN=1 once the owner has approved the run"
  if (env["SCHWARTZ_RUN_BESIDE_OTHERS"] === "1") return undefined
  const busy = [
    ["a llama-server", /(^|[\s/])llama-server(\s|$)/],
    ["an oMLX server", /omlx-server/i],
    ["a `main.ts run` process", /main\.ts run(\s|$)/],
  ] as const
  for (const [name, pattern] of busy) {
    const found = processList.find((line) => pattern.test(line))
    if (found !== undefined) return `refusing to run: ${name} is running: ${found.slice(0, 200)}`
  }
  return undefined
}

const ask = (content: string): InputBlob => ({
  kind: "input",
  messages: [{ role: "user", content }],
})

/** The predecessor's two_sum item and its test file (39ace54e: releases/0/challenges/). */
const TWO_SUM_PROMPT =
  "Write a Python function `two_sum(nums: list[int], target: int) -> list[int]` that returns the indices of two numbers that add up to target. Each input has exactly one solution."
const TWO_SUM_TESTS = `result = two_sum([2, 7, 11, 15], 9)
assert sorted(result) == [0, 1]
result = two_sum([3, 2, 4], 6)
assert sorted(result) == [1, 2]
result = two_sum([3, 3], 6)
assert sorted(result) == [0, 1]
`

export const smokeJob = (modelSpecDigest: string): JobFile => ({
  ...fakeJobFile,
  requesterReference: "smoke-1",
  modelSpecDigest,
  samples: 2,
  items: [
    {
      key: "smoke/multiply",
      input: ask("What is 47 * 89? Reply with just the number."),
      scorer: { kind: "exact-match", expected: "4183", extract: "(-?\\d[\\d,]*)(?:\\.0+(?!\\d))?" },
    },
    {
      key: "smoke/two-sum",
      input: ask(TWO_SUM_PROMPT),
      scorer: { kind: "code-exec", language: "python", testCode: TWO_SUM_TESTS },
    },
    {
      key: "smoke/capital",
      input: ask("What is the capital of France? Reply with just the city name."),
      scorer: { kind: "exact-match", expected: "Paris", ignoreCase: true },
    },
  ],
})

const inspect = async (target: string): Promise<Record<string, unknown>> => {
  const { stdout } = await run(
    process.execPath,
    [`${ROOT}apps/worker/src/main.ts`, "inspect", target],
    {
      env: { PATH: process.env["PATH"] ?? "" },
    },
  )
  return JSON.parse(stdout) as Record<string, unknown>
}

export interface SmokeOptions {
  readonly gguf: string
  readonly runtimeDir: string
  readonly env: Readonly<Record<string, string | undefined>>
  /** `ps -axo pid=,command=` lines. Injected so that a test can show the guard without a model. */
  readonly processList: () => Promise<ReadonlyArray<string>>
  /** Added to the worker's environment, e.g. `LLAMA_SERVER` for the stand-in. */
  readonly workerEnv?: Readonly<Record<string, string>>
  /** Seconds the model may take to load or to answer; leases are set to this. */
  readonly leaseSeconds?: number
  readonly out: (text: string) => void
}

/** Returns the problems found; empty means the resume kept its ticket. Throws on refusal. */
export const runSmoke = async (o: SmokeOptions): Promise<Array<string>> => {
  const why = refusal(o.env, await o.processList())
  if (why !== undefined) throw new Error(why)
  const print = (title: string, value: unknown) =>
    o.out(`${title}\n${JSON.stringify(value, null, 2)}\n\n`)
  const gguf = resolve(o.gguf)
  const runtimeDir = resolve(o.runtimeDir)

  const { runtimeBuild } = (await inspect(runtimeDir)) as { runtimeBuild: string }
  const header = (await inspect(gguf)) as {
    chatTemplateDigest: string | null
    weightsDigest: string
  }
  if (header.chatTemplateDigest === null) throw new Error(`${gguf} has no chat template`)
  const modelSpec: ModelSpec = {
    kind: "model-spec",
    name: basename(gguf)
      .replace(/\.gguf$/, "")
      .slice(0, 128),
    weightsDigests: [header.weightsDigest],
    runtimeFamily: "llamacpp",
    runtimeBuilds: [runtimeBuild],
    chatTemplateDigest: header.chatTemplateDigest,
    sampling: { temperature: 0, topP: 1, topK: 0, minP: 0 },
    systemPrompt: null,
    contextSize: 4096,
    maxTokens: 128,
  }
  const kit: RuntimeKit = {
    env: { RUNTIME: "llamacpp", RUNTIME_DIR: runtimeDir, ...o.workerEnv },
    runtimeBuild,
    weightsFile: gguf,
    modelSpec,
  }
  print("model spec", modelSpec)

  const seconds = o.leaseSeconds ?? 300
  const { scenario: s, close } = await startScenario({
    kit,
    acceptSeconds: seconds,
    leaseSeconds: seconds,
  })
  const problems: Array<string> = []
  try {
    const worker = await s.addWorker("smoke")
    const jobId = await s.addJob("smoke-1", smokeJob(""))
    s.startVerifier()

    // A worker that hands its ticket back waits minutes before it tries again; stop at once instead.
    const stillAlive = async () => {
      const [t] = await tickets(s)
      if (t !== undefined && t.state !== "live" && t.state !== "accepted")
        throw new Error(`the ticket ended ${t.state}: ${JSON.stringify(await usage(s, jobId))}`)
      return false as const
    }

    const crashing = worker.start({ CRASH_AFTER: "2" })
    const crashed = await Promise.race([
      crashing.exited,
      waitFor("the first run to crash", stillAlive, seconds * 4),
    ]).catch((e) => {
      print("first run", { stderrTail: crashing.stderr().slice(-3_000) })
      throw e
    })
    print("first run", { exit: crashed, stderrTail: crashing.stderr().slice(-1_500) })
    const first = only(await tickets(s))
    if (crashed !== "SIGABRT") problems.push(`the first run exited ${crashed}, not by SIGABRT`)

    const resumed = worker.start()
    const done = await waitFor(
      "the job to be accepted and graded",
      async () => {
        const rows = await tickets(s)
        if (rows.length > 1)
          throw new Error("the resume did not keep the ticket: a second one was issued")
        await stillAlive()
        const grades = await gradeDetails(s)
        return (await jobState(s, jobId)).state === "accepted" && grades.length >= 6 && grades
      },
      seconds * 4,
    ).catch((e) => {
      problems.push(e instanceof Error ? e.message : String(e))
      print("second run", { stderrTail: resumed.stderr().slice(-3_000) })
      return undefined
    })

    const rows = await tickets(s)
    print(
      "tickets",
      rows.map((t) => ({
        ticketId: t.ticket.ticketId,
        attempt: t.attempt,
        state: t.state,
        workerId: t.workerId,
      })),
    )
    const last = rows.at(-1)
    if (rows.length !== 1 || last?.ticket.ticketId !== first.ticket.ticketId || last?.attempt !== 1)
      problems.push("the resume did not keep the same ticket as attempt 1")
    if (last?.state !== "accepted") problems.push(`the ticket ended ${last?.state}`)

    const [receipt] = await receipts(s)
    print("receipt", receipt)
    print("grades", done ?? (await gradeDetails(s)))
    const records = await usage(s, jobId).catch(() => [])
    print("usage", records)

    if (receipt !== undefined) {
      const result = await Effect.runPromise(
        decodeResult(await s.resultBytes(receipt.resultDigest)),
      )
      print(
        "completionTokens minus token ids, per execution (the end-of-turn token is generated and not reported)",
        result.executions.map((e) => ({
          input: e.inputDigest.slice(0, 8),
          sample: e.sample,
          completionTokens: e.usage.completionTokens,
          ids: e.tokens.ids.length,
          gap: (e.usage.completionTokens ?? 0) - e.tokens.ids.length,
        })),
      )
    }
    // ponytail: ticket issue to first heartbeat includes the model load only if the worker loads
    // before it heartbeats; the worker logs no load time of its own yet.
    const times = await s.query(
      SqlClient.SqlClient.pipe(
        Effect.flatMap((q) => q`SELECT issued_at, accepted_at FROM tickets`),
      ),
    )
    const t0 = times[0] as { issuedAt?: Date; acceptedAt?: Date | null } | undefined
    const stopAt = Date.now()
    resumed.child.kill("SIGTERM")
    const exit = await resumed.exited
    print("timing", {
      ticketIssuedToFirstHeartbeatMs:
        t0?.issuedAt && t0.acceptedAt ? t0.acceptedAt.getTime() - t0.issuedAt.getTime() : null,
      workerShutdownMs: Date.now() - stopAt,
      workerExit: exit,
      runtimeProcessesLeft: (await processesMatching(worker.home)).length,
    })
  } finally {
    await close()
  }
  return problems
}
