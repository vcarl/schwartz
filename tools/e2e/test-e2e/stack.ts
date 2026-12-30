import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { pullSandboxImage } from "@schwartz/scorers"
import { Effect } from "effect"
import { ROOT, startStack } from "../src/harness.ts"
import { writePages } from "../src/review.ts"

/** vitest globalSetup: the console build and one stack for the run, removed even when tests fail. */
export default async () => {
  await promisify(execFile)("pnpm", ["--filter", "@schwartz/console", "run", "build"], {
    cwd: ROOT,
  })
  await Effect.runPromise(pullSandboxImage)
  const stop = await startStack()
  return async () => {
    await stop()
    await writePages()
  }
}
