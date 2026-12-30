import { spawnSync } from "node:child_process"
import { SANDBOX_IMAGE } from "./sandbox.ts"

/**
 * Gets the sandbox's image if this machine lacks it. Call it before the tests that grade code:
 * `docker create` would get it too, but inside the time that one grading has.
 */
export const pullSandboxImage = () => {
  const docker = (...args: Array<string>) => spawnSync("docker", args, { stdio: "ignore" }).status
  if (docker("image", "inspect", SANDBOX_IMAGE) === 0) return
  if (docker("pull", SANDBOX_IMAGE) !== 0) throw new Error(`could not pull ${SANDBOX_IMAGE}`)
}
