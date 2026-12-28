import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { ROOT, startStack } from "../src/harness.ts"
import { writeScreenshotPage } from "../src/review.ts"

/** vitest globalSetup: the console build and one stack for the run, removed even when tests fail. */
export default async () => {
  await promisify(execFile)("pnpm", ["--filter", "@schwartz/console", "run", "build"], {
    cwd: ROOT,
  })
  const stop = await startStack()
  return async () => {
    await stop()
    await writeScreenshotPage()
  }
}
