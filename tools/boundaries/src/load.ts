import { globSync, readFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { parse } from "yaml"
import type { Project, Workspace } from "./rules.ts"

interface PackageJson {
  readonly name?: string
  readonly dependencies?: Record<string, string>
  readonly devDependencies?: Record<string, string>
  readonly peerDependencies?: Record<string, string>
  readonly optionalDependencies?: Record<string, string>
}

interface WorkspaceYaml {
  readonly packages?: ReadonlyArray<string>
  readonly catalog?: Record<string, string>
}

const readJson = (path: string): PackageJson => JSON.parse(readFileSync(path, "utf8"))

/** Reads pnpm-workspace.yaml and every workspace project's package.json under `root`. */
export const loadWorkspace = (root: string): Workspace => {
  const config: WorkspaceYaml = parse(readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"))
  const manifests = (config.packages ?? []).flatMap((pattern) =>
    globSync(`${pattern}/package.json`, { cwd: root }),
  )
  const projects: Array<Project> = [...new Set(manifests)].sort().map((manifest) => {
    const pkg = readJson(join(root, manifest))
    const dir = relative(root, join(root, dirname(manifest)))
      .split("\\")
      .join("/")
    return {
      dir,
      name: pkg.name ?? dir,
      dependencies: {
        ...pkg.optionalDependencies,
        ...pkg.peerDependencies,
        ...pkg.devDependencies,
        ...pkg.dependencies,
      },
    }
  })
  return { catalog: config.catalog ?? {}, projects }
}
