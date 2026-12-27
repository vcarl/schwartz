/** The models an operator can choose from (SPEC §6.8 `models`, §8.1). */
import { type AvailableModels, digestOf, SchwartzApi } from "@schwartz/contracts"
import { Effect } from "effect"
import { HttpApiClient } from "effect/http-api"
import { maxBodySize } from "./coordinator.ts"
import { type Machine, signRequest } from "./machine.ts"

export type Offer = AvailableModels["models"][number] & { readonly digest: string }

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
  return models.map((m): Offer => ({ ...m, digest: digestOf(m.modelSpec) }))
})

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
