/** The models an operator can choose from (SPEC §6.8 `models`, §8.1). */
import { digestOf, type ModelSpec, SchwartzApi } from "@schwartz/contracts"
import { Effect } from "effect"
import { HttpApiClient } from "effect/http-api"
import { maxBodySize } from "./coordinator.ts"
import { type Machine, signRequest } from "./machine.ts"

export interface Offer {
  readonly digest: string
  readonly name: string
  readonly modelSpec: ModelSpec
  /** Of the files the spec says where to download. Its own numbers: they are what `pull` will take. */
  readonly downloadBytes: number
  /** Files the spec names no source for. */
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
            `the node did not list its models (${e._tag === "RequestRefused" ? e.reason : e._tag}); run \`schwartz-worker doctor\``,
          ),
        ),
      ),
    )
  return models.map(
    ({ modelSpec }): Offer => ({
      digest: digestOf(modelSpec),
      name: modelSpec.name,
      modelSpec,
      downloadBytes: modelSpec.weightsSources.reduce((sum, s) => sum + s.size, 0),
      withoutSource: modelSpec.weightsDigests.length - modelSpec.weightsSources.length,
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
