/** `RUNTIME_DIR=<llama.cpp build dir> SCHWARTZ_ALLOW_MODEL_RUN=1 pnpm smoke <model.gguf>` */
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { startStack } from "./harness.ts"
import { refusal, runSmoke } from "./smoke-run.ts"

const gguf = process.argv[2]
const runtimeDir = process.env["RUNTIME_DIR"]
if (gguf === undefined || runtimeDir === undefined) {
  process.stderr.write("usage: RUNTIME_DIR=<runtime directory> pnpm smoke <model.gguf>\n")
  process.exit(2)
}
const processList = async () =>
  (
    await promisify(execFile)("ps", ["-axo", "pid=,command="], { maxBuffer: 16 * 1024 * 1024 })
  ).stdout
    .split("\n")
    .filter((line) => line.trim() !== "")

// Refuse before the stack starts, so a refusal costs nothing.
const why = refusal(process.env, await processList())
if (why !== undefined) {
  process.stderr.write(`${why}\n`)
  process.exit(3)
}
const stop = await startStack()
let code = 0
try {
  const problems = await runSmoke({
    gguf,
    runtimeDir,
    env: process.env,
    processList,
    out: (text) => void process.stdout.write(text),
  })
  for (const p of problems) process.stderr.write(`FAIL: ${p}\n`)
  if (problems.length > 0) code = 1
} catch (e) {
  process.stderr.write(`${e instanceof Error ? e.stack : e}\n`)
  code = 1
} finally {
  await stop().catch(() => undefined)
}
process.exit(code)
