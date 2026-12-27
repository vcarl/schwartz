import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { loadWorkspace } from "./load.ts"
import { check, type Project, type Workspace } from "./rules.ts"

const project = (
  dir: string,
  name: string,
  dependencies: Record<string, string> = {},
): Project => ({
  dir,
  name,
  dependencies,
})

const base: ReadonlyArray<Project> = [
  project("packages/contracts", "@schwartz/contracts"),
  project("packages/scorers", "@schwartz/scorers", { "@schwartz/contracts": "workspace:*" }),
  project("packages/db-schema", "@schwartz/db-schema"),
  project("packages/artifact-store", "@schwartz/artifact-store"),
  project("packages/worker-core", "@schwartz/worker-core", {
    "@schwartz/contracts": "workspace:*",
  }),
  project("apps/worker", "@schwartz/worker", { "@schwartz/worker-core": "workspace:*" }),
  project("services/coordinator", "@schwartz/coordinator"),
  project("services/verifier", "@schwartz/verifier", { "@schwartz/scorers": "workspace:*" }),
]

const workspace = (
  projects: ReadonlyArray<Project>,
  catalog: Record<string, string> = { effect: "^4.2.1" },
): Workspace => ({ catalog, projects })

const replace = (name: string, deps: Record<string, string>): Array<Project> =>
  base.map((p) => (p.name === name ? { ...p, dependencies: { ...p.dependencies, ...deps } } : p))

const rules = (ws: Workspace) => check(ws).map((v) => `${v.project}:${v.rule}`)

describe("boundaries", () => {
  it("accepts a well-formed workspace", () => {
    expect(check(workspace(base))).toEqual([])
  })

  it("passes on this repository", () => {
    const root = fileURLToPath(new URL("../../..", import.meta.url))
    expect(check(loadWorkspace(root))).toEqual([])
  })

  it("refuses depending on an app or a service", () => {
    expect(
      rules(workspace(replace("@schwartz/verifier", { "@schwartz/coordinator": "workspace:*" }))),
    ).toEqual(["@schwartz/verifier:layers"])
    expect(
      rules(workspace(replace("@schwartz/contracts", { "@schwartz/worker": "workspace:*" }))),
    ).toEqual(["@schwartz/contracts:layers"])
  })

  it("requires the workspace protocol for internal dependencies", () => {
    expect(
      rules(workspace(replace("@schwartz/scorers", { "@schwartz/contracts": "^0.0.0" }))),
    ).toEqual(["@schwartz/scorers:workspace-protocol"])
    expect(
      rules(workspace(replace("@schwartz/scorers", { "@schwartz/nope": "workspace:*" }))),
    ).toEqual(["@schwartz/scorers:workspace-protocol"])
  })

  it("refuses worker code reaching scorers, even transitively", () => {
    const violations = check(
      workspace(replace("@schwartz/contracts", { "@schwartz/scorers": "workspace:*" })),
    )
    // contracts -> scorers -> contracts is a cycle but not a layer violation; the reach rule fires.
    expect(violations.map((v) => v.message)).toEqual([
      "reaches @schwartz/worker -> @schwartz/worker-core -> @schwartz/contracts -> @schwartz/scorers: workers have no scorer code and no expected answers (SPEC §3.5, §7.2)",
      "reaches @schwartz/worker-core -> @schwartz/contracts -> @schwartz/scorers: workers have no scorer code and no expected answers (SPEC §3.5, §7.2)",
    ])
  })

  it("refuses worker code reaching db-schema", () => {
    expect(
      rules(workspace(replace("@schwartz/worker-core", { "@schwartz/db-schema": "workspace:*" }))),
    ).toEqual(["@schwartz/worker:forbidden-reach", "@schwartz/worker-core:forbidden-reach"])
  })

  it("refuses code that ships elsewhere reaching the artifact store", () => {
    const dep = { "@schwartz/artifact-store": "workspace:*" }
    const elsewhere = [
      project("apps/site", "@schwartz/site", dep),
      project("apps/console", "@schwartz/console", dep),
    ]
    expect(
      rules(workspace([...replace("@schwartz/worker-core", dep), ...elsewhere])).sort(),
    ).toEqual([
      "@schwartz/console:forbidden-reach",
      "@schwartz/site:forbidden-reach",
      "@schwartz/worker-core:forbidden-reach",
      "@schwartz/worker:forbidden-reach",
    ])
    expect(rules(workspace(replace("@schwartz/coordinator", dep)))).toEqual([])
  })

  it("requires effect dependencies to come from an Effect 4 catalog entry", () => {
    expect(rules(workspace(replace("@schwartz/contracts", { effect: "^4.2.1" })))).toEqual([
      "@schwartz/contracts:effect-4",
    ])
    expect(rules(workspace(replace("@schwartz/contracts", { effect: "catalog:" })))).toEqual([])
    expect(
      rules(
        workspace(replace("@schwartz/contracts", { effect: "catalog:" }), { effect: "^3.19.0" }),
      ),
    ).toEqual(["@schwartz/contracts:effect-4"])
    expect(
      rules(workspace(replace("@schwartz/contracts", { "@effect/platform": "catalog:" }))),
    ).toEqual(["@schwartz/contracts:effect-4"])
  })

  it("refuses projects outside the layout", () => {
    expect(rules(workspace([...base, project("lib/thing", "@schwartz/thing")]))).toEqual([
      "@schwartz/thing:layout",
    ])
  })
})
