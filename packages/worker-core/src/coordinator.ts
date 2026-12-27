/** The coordinator client, and the two kinds of plain HTTP a worker does with presigned URLs. */
import { type Envelope, LIMITS, SchwartzApi } from "@schwartz/contracts"
import { ByteSize, Effect, Schedule } from "effect"
import { HttpClient, HttpClientRequest, HttpIncomingMessage } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { advertisement, type Machine, signRequest } from "./machine.ts"

/** Every client and server sets this (SPEC §5.2). */
export const maxBodySize = Effect.provideService(
  HttpIncomingMessage.MaxBodySize,
  ByteSize.bytes(LIMITS.bodyBytes),
)

/** Retries what may be a network problem; the coordinator's own answers are final. */
export const retried = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.retry(effect, {
    schedule: Schedule.exponential(250),
    times: 5,
    while: (e) => e._tag !== "RequestRefused" && e._tag !== "TicketNotLive",
  })

export const makeCoordinator = Effect.fn("makeCoordinator")(function* (
  machine: Machine,
  baseUrl: string,
  runtimeBuild: string,
  modelSpecs: ReadonlyArray<string>,
) {
  const { worker } = yield* HttpApiClient.make(SchwartzApi, { baseUrl })
  const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk)
  const sign = <const K extends string, F extends object>(kind: K, fields: F) =>
    signRequest(machine, kind, fields)

  return {
    poll: Effect.suspend(() =>
      worker.poll({
        payload: sign("poll", { advertisement: advertisement(machine, runtimeBuild, modelSpecs) }),
      }),
    ).pipe(
      maxBodySize,
      Effect.map((r) => r.assignment),
    ),
    heartbeat: (ticketDigest: string, progress: number) =>
      Effect.suspend(() =>
        worker.heartbeat({ payload: sign("heartbeat", { ticketDigest, progress }) }),
      ).pipe(maxBodySize),
    release: (ticketDigest: string, reason: string) =>
      Effect.suspend(() =>
        worker.release({ payload: sign("release", { ticketDigest, reason }) }),
      ).pipe(maxBodySize),
    upload: (ticketDigest: string, resultDigest: string, size: number) =>
      Effect.suspend(() =>
        worker.upload({ payload: sign("upload", { ticketDigest, resultDigest, size }) }),
      ).pipe(
        maxBodySize,
        Effect.map((r) => r.url),
      ),
    finalize: (envelope: Envelope) =>
      Effect.suspend(() => worker.finalize({ payload: sign("finalize", { envelope }) })).pipe(
        maxBodySize,
      ),
    /** A presigned GET; the body limit bounds what is read. */
    getBytes: (url: string) =>
      http.execute(HttpClientRequest.get(url)).pipe(
        Effect.flatMap((response) => response.arrayBuffer),
        Effect.map((buffer) => new Uint8Array(buffer)),
        maxBodySize,
      ),
    /** A presigned PUT of exactly these bytes. */
    putBytes: (url: string, bytes: Uint8Array) =>
      http.execute(HttpClientRequest.put(url).pipe(HttpClientRequest.bodyUint8Array(bytes))).pipe(
        Effect.flatMap((response) => response.arrayBuffer),
        Effect.asVoid,
        maxBodySize,
      ),
  }
})

export type Coordinator = Effect.Success<ReturnType<typeof makeCoordinator>>
