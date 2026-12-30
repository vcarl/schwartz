/** The models an operator can choose from, and what keeps chosen ones idle (SPEC §5.6, §6.8, §8.1). */
import { existsSync } from "node:fs"
import {
  digestOf,
  type ModelSpec,
  type RuntimeRef,
  SchwartzApi,
  type WeightsSources,
} from "@schwartz/contracts"
import { Effect } from "effect"
import { HttpApiClient } from "effect/http-api"
import { isOldNode, maxBodySize, oldNodeAdvice } from "./coordinator.ts"
import { type Machine, signRequest } from "./machine.ts"
import { knownModelSpecs, knownSources, oldModelSpecs, weightsPath } from "./weights.ts"

export interface Offer {
  readonly digest: string
  readonly name: string
  readonly modelSpec: ModelSpec
  readonly weightsSources: WeightsSources
  /** Of the files the node says where to download. Its own numbers: they are what `pull` will take. */
  readonly downloadBytes: number
  /** Files the node names no source for. */
  readonly withoutSource: number
}

/** What the node offers for this runtime build, newest first. */
export const offeredModels = Effect.fn("offeredModels")(function* (
  machine: Machine,
  coordinatorUrl: string,
  runtimeBuild: string,
) {
  const { worker } = yield* HttpApiClient.make(SchwartzApi, { baseUrl: coordinatorUrl })
  const { models } = yield* worker
    .models({ payload: signRequest(machine, "models", { runtimeBuilds: [runtimeBuild] }) })
    .pipe(
      maxBodySize,
      Effect.timeout(15_000),
      Effect.catch((e) =>
        Effect.die(
          new Error(
            isOldNode(e)
              ? oldNodeAdvice(coordinatorUrl)
              : `the node did not list its models (${e._tag === "RequestRefused" ? e.reason : e._tag}); run \`schwartz-worker doctor\``,
          ),
        ),
      ),
    )
  return models.map(
    ({ modelSpec, weightsSources }): Offer => ({
      digest: digestOf(modelSpec),
      name: modelSpec.name,
      modelSpec,
      weightsSources,
      downloadBytes: weightsSources.reduce((sum, s) => sum + s.size, 0),
      withoutSource: modelSpec.weightsDigests.length - weightsSources.length,
    }),
  )
})

/** e.g. `12.0 GiB`, `12.0 GiB + 1 file without a download`. */
export const sizeOf = ({ downloadBytes, withoutSource }: Offer): string => {
  const size = `${(downloadBytes / 2 ** 30).toFixed(1)} GiB`
  if (withoutSource === 0) return size
  const files = `${withoutSource} file${withoutSource === 1 ? "" : "s"} without a download`
  return downloadBytes === 0 ? files : `${size} + ${files}`
}

/** The one offer a person means by a name, a digest or the start of one. */
export const pick = <O extends { readonly digest: string; readonly name: string }>(
  offers: ReadonlyArray<O>,
  wanted: string,
): O => {
  const found = offers.filter(
    (o) => o.name === wanted || (wanted.length >= 6 && o.digest.startsWith(wanted)),
  )
  const [one] = found
  if (one === undefined) throw new Error(`no model is called ${JSON.stringify(wanted)}`)
  if (found.length > 1)
    throw new Error(
      `several models match ${JSON.stringify(wanted)}; use a digest: ${found.map((o) => o.digest.slice(0, 12)).join(", ")}`,
    )
  return one
}

type Build = Pick<RuntimeRef, "family" | "version" | "backend" | "artifactDigest">

/**
 * What to tell the owner when the node offers a build nothing. The node does not say whether it does
 * not know the build or has no model for it, so neither do we. No command with values from here: an
 * owner should run nothing that comes from an operator's machine (SPEC §5.6).
 */
export const nothingOffered = (build: Build): string =>
  `that this machine has the build ${build.family} ${build.version}, ${build.backend}, digest ${build.artifactDigest}. Either their node does not know it, and \`runtime add-supported\` there adds every build this worker comes with, or it has no ${build.family} model yet`

/**
 * Each chosen model that cannot get work on this machine, and why (SPEC §5.6). `offered` holds the
 * digests the node offers this runtime; `advertised` those the runtime can run now, if it is running.
 */
export const idleModels = (
  home: string,
  runtime: Build,
  offered: ReadonlySet<string>,
  advertised: ReadonlyArray<string> | null = null,
): ReadonlyArray<string> => {
  const old = [...oldModelSpecs(home)].map(
    ([digest, { name }]) =>
      `${name} (${digest.slice(0, 12)}): it was chosen in an older format, and has to be chosen again with \`schwartz-worker model choose\`. Its files stay, so nothing is downloaded again.`,
  )
  const known = [...knownModelSpecs(home)]
  if (old.length + known.length === 0 && (advertised ?? []).length === 0)
    return ["no model is chosen: see `schwartz-worker model list`"]
  const why = (digest: string, spec: ModelSpec): string | undefined => {
    if (spec.runtimeFamily !== runtime.family)
      return `it needs the runtime ${spec.runtimeFamily}, and this machine has ${runtime.family}`
    if (offered.size === 0)
      return `the node offers nothing for this machine. Tell its owner ${nothingOffered(runtime)}`
    if (!offered.has(digest))
      return "the node does not offer it: see `schwartz-worker model list` for those it does"
    if (advertised?.includes(digest)) return undefined
    const missing = spec.weightsDigests.filter((w) => !existsSync(weightsPath(home, w)))
    const sources = knownSources(home, digest)
    if (missing.some((w) => !sources.some((s) => s.digest === w)))
      return "its files are not here and the node names no download for them: add them with `schwartz-worker weights add <file>`"
    if (missing.length > 0) return "its files are not here yet: the running worker downloads them"
    return advertised === null
      ? undefined
      : "it did not load: the worker's log says why, and when it is tried again"
  }
  return [
    ...old,
    ...known.flatMap(([digest, spec]) => {
      const reason = why(digest, spec)
      return reason === undefined ? [] : [`${spec.name} (${digest.slice(0, 12)}): ${reason}`]
    }),
  ]
}
