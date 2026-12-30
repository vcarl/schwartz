/**
 * Workspace dependency rules, from every package.json. Fails if one is broken.
 * Biome refuses imports of Effect 3 packages, and pnpm those that no package.json names.
 */
import { globSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const yaml = readFileSync(`${root}pnpm-workspace.yaml`, "utf8")
/** One top-level key of pnpm-workspace.yaml with its lines. */
const section = (key) => yaml.split(/^(?=\w)/m).find((part) => part.startsWith(`${key}:\n`)) ?? ""

const LAYOUT = ["apps", "services", "packages", "tools"]
/** What code that ships to others must never reach, even through another package. */
const FORBIDDEN = {
  // Workers have no scorer code and no expected answers (SPEC §3.5, §7.2).
  "@schwartz/scorers": ["apps/worker", "packages/worker-core"],
  // Postgres is the coordinator's, and only services hold store credentials (SPEC §5.1, §5.2, §9.3).
  "@schwartz/db-schema": ["apps/worker", "packages/worker-core", "apps/site", "apps/console"],
  "@schwartz/artifact-store": ["apps/worker", "packages/worker-core", "apps/site", "apps/console"],
}

/** Every broken rule, in projects `{ dir, name, deps }` with this `catalog:` section. */
const problems = (projects, catalog) => {
  const byName = new Map(projects.map((p) => [p.name, p]))
  const reached = (from, seen = new Set()) => {
    for (const dep of Object.keys(byName.get(from)?.deps ?? {}))
      if (byName.has(dep) && !seen.has(dep)) reached(dep, seen.add(dep))
    return seen
  }
  const effect4 = (dep) =>
    catalog.split("\n").some((line) => /^ {2}"?([^":]+)"?: [\^~]?4\.\d/.exec(line)?.[1] === dep)
  const allowed = (dep, range) => {
    if (byName.has(dep) || dep.startsWith("@schwartz/"))
      return range.startsWith("workspace:") && byName.get(dep)?.dir.startsWith("packages/")
        ? null
        : 'must be "workspace:*" and in packages/ (SPEC §9.3)'
    if (dep !== "effect" && !dep.startsWith("@effect/")) return null
    return range === "catalog:" && effect4(dep)
      ? null
      : "must come from the catalog, as Effect 4 (SPEC §9.4)"
  }
  return projects.flatMap(({ dir, name, deps }) => [
    ...(LAYOUT.includes(dir.split("/")[0]) ? [] : [`${name}: ${dir} is not in SPEC §9.3`]),
    ...Object.entries(deps).flatMap(([dep, range]) => {
      const why = allowed(dep, range)
      return why === null ? [] : [`${name}: ${dep} ${why}`]
    }),
    ...[...reached(name)]
      .filter((dep) => FORBIDDEN[dep]?.includes(dir))
      .map((dep) => `${name} must never reach ${dep}`),
  ])
}

const patterns = [...section("packages").matchAll(/^ {2}- "?([^"\n]+)"?$/gm)].map((m) => m[1])
const projects = globSync(
  patterns.map((pattern) => `${pattern}/package.json`),
  { cwd: root },
).map((file) => {
  const pkg = JSON.parse(readFileSync(`${root}${file}`, "utf8"))
  const { name, optionalDependencies, peerDependencies, devDependencies, dependencies } = pkg
  const deps = { ...optionalDependencies, ...peerDependencies, ...devDependencies, ...dependencies }
  return { dir: file.replace("/package.json", ""), name, deps }
})

/** The check itself, on every run: each of these must be found, or a rule above has stopped working. */
const PLANTED = [
  ["packages/contracts", "@schwartz/scorers", "workspace:*", "worker must never reach"],
  ["packages/contracts", "@schwartz/db-schema", "workspace:*", "console must never reach"],
  ["packages/contracts", "@schwartz/artifact-store", "workspace:*", "console must never reach"],
  ["services/verifier", "@schwartz/coordinator", "workspace:*", "in packages/"],
  ["packages/scorers", "@schwartz/contracts", "^0.0.0", "in packages/"],
  ["packages/contracts", "effect", "^4.2.1", "Effect 4"],
  ["packages/contracts", "@effect/platform", "catalog:", "Effect 4"],
]
const catalog = section("catalog")
const missed = PLANTED.filter(([dir, dep, range, found]) => {
  const broken = projects.map((p) =>
    p.dir === dir ? { ...p, deps: { ...p.deps, [dep]: range } } : p,
  )
  return !problems(broken, catalog).some((problem) => problem.includes(found))
})
if (missed.length > 0) throw new Error(`these are no longer found: ${JSON.stringify(missed)}`)

const found = problems(projects, catalog)
for (const problem of found) console.error(problem)
console.log(`boundaries: ${projects.length} projects, ${found.length} problems`)
process.exitCode = found.length === 0 ? 0 : 1
