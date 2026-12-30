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

/** Read strictly: a line that this does not understand would leave projects out without a word. */
const patterns = section("packages")
  .split("\n")
  .slice(1)
  .filter((line) => !/^\s*(#|$)/.test(line))
  .map((line) => {
    const pattern = /^ {2}- ("?)([\w*/.-]+)\1$/.exec(line)?.[2]
    if (pattern === undefined || globSync(`${pattern}/package.json`, { cwd: root }).length === 0)
      throw new Error(`pnpm-workspace.yaml: no projects read from "${line.trim()}"`)
    return pattern
  })
const projects = globSync(
  patterns.map((pattern) => `${pattern}/package.json`),
  { cwd: root },
).map((file) => {
  const pkg = JSON.parse(readFileSync(`${root}${file}`, "utf8"))
  const { name, optionalDependencies, peerDependencies, devDependencies, dependencies } = pkg
  const deps = { ...optionalDependencies, ...peerDependencies, ...devDependencies, ...dependencies }
  return { dir: file.replace("/package.json", ""), name, deps }
})

const catalog = section("catalog")
/** The projects, with one more dependency in the one at `dir`. */
const plant = (dir, dep, range = "workspace:*") =>
  projects.map((p) => (p.dir === dir ? { ...p, deps: { ...p.deps, [dep]: range } } : p))
/** The check itself, on every run: each of these must be found, or a rule above has stopped working. */
const PLANTED = [
  ["worker must never reach", plant("packages/contracts", "@schwartz/scorers")],
  ["console must never reach", plant("packages/contracts", "@schwartz/db-schema")],
  ["console must never reach", plant("packages/contracts", "@schwartz/artifact-store")],
  ["site must never reach", plant("apps/site", "@schwartz/db-schema")],
  ["site must never reach", plant("apps/site", "@schwartz/artifact-store")],
  ["in packages/", plant("services/verifier", "@schwartz/coordinator")],
  ["in packages/", plant("packages/scorers", "@schwartz/contracts", "^0.0.0")],
  ["Effect 4", plant("packages/contracts", "effect", "^4.2.1")],
  ["Effect 4", plant("packages/contracts", "@effect/platform", "catalog:")],
  ["Effect 4", projects, catalog.replace(/^ {2}effect: .*$/m, "  effect: ^3.19.0")],
  ["not in SPEC §9.3", [...projects, { dir: "lib/x", name: "x", deps: {} }]],
]
PLANTED.forEach(([rule, broken, versions = catalog], i) => {
  if (!problems(broken, versions).some((problem) => problem.includes(rule)))
    throw new Error(`violation ${i + 1} of PLANTED is no longer found: ${rule}`)
})

const found = problems(projects, catalog)
for (const problem of found) console.error(problem)
console.log(`boundaries: ${projects.length} projects, ${found.length} problems`)
process.exitCode = found.length === 0 ? 0 : 1
