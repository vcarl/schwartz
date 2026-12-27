import { fakeJobFile } from "@schwartz/contracts/fixtures"
import type { Proc, Scenario, WorkerHandle } from "./harness.ts"
import { waitFor } from "./harness.ts"
import { jobState, waitForGrades } from "./queries.ts"

/** Items times samples: what a fully graded fake job holds. */
export const EXECUTIONS = fakeJobFile.items.length * fakeJobFile.samples

/** One job through the real worker and verifier, until it is accepted and graded. */
export const runOneJob = async (
  s: Scenario,
): Promise<{ jobId: string; worker: WorkerHandle; processes: Array<Proc> }> => {
  const worker = await s.addWorker("one")
  const jobId = await s.addJob("job-1")
  const processes = [s.startVerifier(), worker.start()]
  try {
    await waitFor(
      "the job to be accepted",
      async () => (await jobState(s, jobId)).state === "accepted",
    )
    await waitForGrades(s, EXECUTIONS)
  } catch (e) {
    throw new Error(
      `${e instanceof Error ? e.message : e}\n--- worker\n${processes[1]?.stderr()}\n--- verifier\n${processes[0]?.stderr()}`,
    )
  }
  return { jobId, worker, processes }
}
