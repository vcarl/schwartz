/** Helpers for tests and the smoke script that run a real runtime process (stand-in or llama.cpp). */
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)

/** Command lines of every process whose command line contains `needle`. */
export const processesMatching = async (needle: string): Promise<Array<string>> => {
  const { stdout } = await run("ps", ["-axo", "pid=,command="], { maxBuffer: 16 * 1024 * 1024 })
  return stdout
    .split("\n")
    .filter((line) => line.includes(needle) && !line.includes("ps -axo"))
    .map((line) => line.trim())
}

/** One verifier's sandbox containers still present, running or not (SPEC §5.2). Others may be grading. */
export const sandboxContainers = async (
  verifierPid: number | undefined,
): Promise<Array<string>> => {
  const { stdout } = await run("docker", [
    "ps",
    "-a",
    "--filter",
    `name=schwartz-scorer-${verifierPid}-`,
    "--format",
    "{{.Names}}",
  ])
  return stdout.split("\n").filter((n) => n !== "")
}
