/**
 * Workspace dependency rules. Each rule cites the part of docs/SPEC.md it enforces.
 * Pure: takes a description of the workspace, returns every violation.
 */

export type Kind = "app" | "service" | "package" | "content" | "tool"

export interface Project {
  /** Directory relative to the workspace root, e.g. "packages/contracts". */
  readonly dir: string
  readonly name: string
  /** dependencies, devDependencies, peerDependencies and optionalDependencies merged. */
  readonly dependencies: Readonly<Record<string, string>>
}

export interface Workspace {
  readonly catalog: Readonly<Record<string, string>>
  readonly projects: ReadonlyArray<Project>
}

export interface Violation {
  readonly project: string
  readonly rule: string
  readonly message: string
}

const KINDS: Readonly<Record<string, Kind>> = {
  apps: "app",
  services: "service",
  packages: "package",
  content: "content",
  tools: "tool",
}

export const kindOf = (dir: string): Kind | undefined => {
  const top = dir.split("/")[0]
  return top === undefined ? undefined : KINDS[top]
}

/**
 * Code that must never be reachable, even transitively, from code that ships somewhere else.
 */
export const FORBIDDEN_REACH: ReadonlyArray<{
  readonly from: ReadonlyArray<string>
  readonly forbidden: ReadonlyArray<string>
  readonly reason: string
}> = [
  {
    from: ["@schwartz/worker", "@schwartz/worker-core"],
    forbidden: ["@schwartz/scorers"],
    reason: "workers have no scorer code and no expected answers (SPEC §3.5, §7.2)",
  },
  {
    from: ["@schwartz/worker", "@schwartz/worker-core", "@schwartz/site", "@schwartz/console"],
    forbidden: ["@schwartz/db-schema"],
    reason: "Postgres is owned by the coordinator and never exposed (SPEC §5.1, §5.2)",
  },
  {
    from: ["@schwartz/worker", "@schwartz/worker-core", "@schwartz/site", "@schwartz/console"],
    forbidden: ["@schwartz/artifact-store"],
    reason: "only services hold store credentials; workers use presigned URLs (SPEC §5.2, §9.3)",
  },
]

const isEffect = (dep: string): boolean => dep === "effect" || dep.startsWith("@effect/")
const isEffect4Range = (range: string): boolean => /^[\^~]?4\.\d/.test(range)

export const check = (workspace: Workspace): Array<Violation> => {
  const violations: Array<Violation> = []
  const byName = new Map(workspace.projects.map((p) => [p.name, p]))
  const report = (project: string, rule: string, message: string) =>
    violations.push({ project, rule, message })

  for (const project of workspace.projects) {
    const kind = kindOf(project.dir)
    if (kind === undefined) {
      report(project.name, "layout", `${project.dir} is outside the SPEC §9.3 layout`)
      continue
    }

    for (const [dep, range] of Object.entries(project.dependencies)) {
      const target = byName.get(dep)
      if (target !== undefined) {
        if (!range.startsWith("workspace:")) {
          report(
            project.name,
            "workspace-protocol",
            `${dep} must use "workspace:*", got "${range}"`,
          )
        }
        const targetKind = kindOf(target.dir)
        if (targetKind !== "package") {
          report(
            project.name,
            "layers",
            `depends on ${dep} (${targetKind ?? "unknown"}); only packages/* may be depended on (SPEC §9.3)`,
          )
        }
      } else if (dep.startsWith("@schwartz/")) {
        report(project.name, "workspace-protocol", `${dep} is not a workspace project`)
      }

      if (isEffect(dep)) {
        if (range !== "catalog:") {
          report(project.name, "effect-4", `${dep} must use "catalog:", got "${range}" (SPEC §9.4)`)
        } else {
          const pinned = workspace.catalog[dep]
          if (pinned === undefined || !isEffect4Range(pinned)) {
            report(
              project.name,
              "effect-4",
              `${dep} must be pinned to Effect 4 in the catalog, got "${pinned ?? "missing"}" (SPEC §9.4)`,
            )
          }
        }
      }
    }
  }

  for (const rule of FORBIDDEN_REACH) {
    for (const from of rule.from) {
      const path = findPath(byName, from, new Set(rule.forbidden))
      if (path !== undefined) {
        report(from, "forbidden-reach", `reaches ${path.join(" -> ")}: ${rule.reason}`)
      }
    }
  }

  return violations
}

/** Breadth-first search over workspace dependencies; returns the first path to a target. */
const findPath = (
  byName: ReadonlyMap<string, Project>,
  from: string,
  targets: ReadonlySet<string>,
): Array<string> | undefined => {
  const queue: Array<Array<string>> = [[from]]
  const seen = new Set([from])
  for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
    const last = path[path.length - 1]
    const project = last === undefined ? undefined : byName.get(last)
    for (const dep of Object.keys(project?.dependencies ?? {})) {
      if (seen.has(dep) || !byName.has(dep)) continue
      seen.add(dep)
      const next = [...path, dep]
      if (targets.has(dep)) return next
      queue.push(next)
    }
  }
  return undefined
}
