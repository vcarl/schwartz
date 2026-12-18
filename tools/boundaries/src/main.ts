import { fileURLToPath } from "node:url"
import { loadWorkspace } from "./load.ts"
import { check } from "./rules.ts"

const root = fileURLToPath(new URL("../../..", import.meta.url))
const workspace = loadWorkspace(root)
const violations = check(workspace)

if (violations.length === 0) {
  console.log(`boundaries: ${workspace.projects.length} projects, no violations`)
} else {
  for (const v of violations) console.error(`${v.project} [${v.rule}] ${v.message}`)
  console.error(`boundaries: ${violations.length} violation(s)`)
  process.exitCode = 1
}
