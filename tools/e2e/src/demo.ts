/** `pnpm demo`: one job through the real services, then its receipt and usage record. */

import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { startScenario, startStack } from "./harness.ts"
import { runOneJob } from "./job.ts"
import { receipts, usage } from "./queries.ts"
import { reviewDir, sanitize } from "./review.ts"

const stop = await startStack()
let closeScenario: (() => Promise<void>) | undefined
let code = 0
const cleanup = async () => {
  await closeScenario?.().catch(() => undefined)
  await stop().catch(() => undefined)
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => void cleanup().then(() => process.exit(130)))
try {
  const { scenario, close } = await startScenario()
  closeScenario = close
  const { jobId } = await runOneJob(scenario)
  const print = (title: string, value: unknown) =>
    process.stdout.write(`${title}\n${JSON.stringify(value, null, 2)}\n\n`)
  const receipt = (await receipts(scenario))[0]
  const records = await usage(scenario, jobId)
  print("receipt", receipt)
  print("usage", records)
  if (reviewDir !== undefined && receipt !== undefined) {
    const [u] = records
    const q = u?.quantities[0]
    const text = [
      "## One job through the real services",
      "",
      `**Verdict: ${receipt.verdict}.** Checks passed: ${receipt.checks.join(", ")}.`,
      "",
      `Usage: attempt ${u?.attempt} ${u?.outcome}, ${q?.executionsCompleted}/${q?.executionsRequested} executions, ` +
        `${q?.workerCounts.outputTokens} output tokens by the worker's count and ${q?.nodeCounts.outputTokens} by the node's.`,
      "",
      "<details><summary>Raw JSON</summary>",
      "",
      "```json",
      JSON.stringify({ receipt, usage: records }, null, 2),
      "```",
      "",
      "</details>",
      "",
    ].join("\n")
    await mkdir(reviewDir, { recursive: true })
    await writeFile(join(reviewDir, "demo.md"), sanitize(text))
  }
} catch (e) {
  process.stderr.write(`${e instanceof Error ? e.stack : e}\n`)
  code = 1
} finally {
  await cleanup()
}
process.exit(code)
