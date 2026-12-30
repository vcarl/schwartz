import { fakeJobFile } from "@schwartz/contracts/fixtures"
import type { Scenario, WorkerHandle } from "./harness.ts"
import { waitFor } from "./harness.ts"
import { jobState } from "./queries.ts"

/** Items times samples: what the result of a fake job holds. */
export const EXECUTIONS = fakeJobFile.items.length * fakeJobFile.samples

/** One job through the real worker, until it is accepted. */
export const runOneJob = async (s: Scenario): Promise<{ jobId: string; worker: WorkerHandle }> => {
  const worker = await s.addWorker("one")
  const jobId = await s.addJob("job-1")
  const process = worker.start()
  try {
    await waitFor(
      "the job to be accepted",
      async () => (await jobState(s, jobId)).state === "accepted",
    )
  } catch (e) {
    throw new Error(`${e instanceof Error ? e.message : e}\n--- worker\n${process.stderr()}`)
  }
  return { jobId, worker }
}
