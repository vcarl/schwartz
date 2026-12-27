/** `pnpm demo`: one job through the real services, then its receipt, grades and usage record. */
import { startScenario, startStack } from "./harness.ts"
import { runOneJob } from "./job.ts"
import { grades, receipts, usage } from "./queries.ts"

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
  print("receipt", (await receipts(scenario))[0])
  print("grades", await grades(scenario))
  print("usage", await usage(scenario, jobId))
} catch (e) {
  process.stderr.write(`${e instanceof Error ? e.stack : e}\n`)
  code = 1
} finally {
  await cleanup()
}
process.exit(code)
