/** The coordinator client, and the two kinds of plain HTTP a worker does with presigned URLs. */
import { type Envelope, LIMITS, SchwartzApi } from "@schwartz/contracts"
import { ByteSize, Effect } from "effect"
import { HttpClient, HttpClientRequest, HttpIncomingMessage } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { advertisement, type Machine, signRequest } from "./machine.ts"

/** Every client and server sets this (SPEC §5.2). */
export const maxBodySize = Effect.provideService(
  HttpIncomingMessage.MaxBodySize,
  ByteSize.bytes(LIMITS.bodyBytes),
)

const MAX_BACKOFF_MS = 15_000
/** Plain requests; a result moves at least this fast or the attempt is abandoned. */
const REQUEST_MS = 10_000
const transferMs = (bytes: number) => 30_000 + bytes / 100

/** The coordinator's own answers are final; everything else may be a network problem. */
export const isFinal = (e: { readonly _tag: string }) =>
  e._tag === "RequestRefused" || e._tag === "TicketNotLive"

/**
 * Retries with backoff (250 ms doubling to 15 s) until the coordinator answers for good or the
 * clock reaches `deadline` (SPEC §5.5: a worker keeps retrying until the lease is declared over
 * or the ticket reaches its hard expiry).
 */
export const retried = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>,
  deadline: number,
  delayMs = 250,
): Effect.Effect<A, E, R> =>
  effect.pipe(
    Effect.catch((e) =>
      isFinal(e) || Date.now() + delayMs >= deadline
        ? Effect.fail(e)
        : Effect.sleep(delayMs).pipe(
            Effect.andThen(retried(effect, deadline, Math.min(delayMs * 2, MAX_BACKOFF_MS))),
          ),
    ),
  )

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
      Effect.timeout(REQUEST_MS),
      Effect.map((r) => r.assignment),
    ),
    heartbeat: (ticketDigest: string, progress: number) =>
      Effect.suspend(() =>
        worker.heartbeat({ payload: sign("heartbeat", { ticketDigest, progress }) }),
      ).pipe(maxBodySize, Effect.timeout(REQUEST_MS)),
    release: (ticketDigest: string, reason: string) =>
      Effect.suspend(() =>
        worker.release({ payload: sign("release", { ticketDigest, reason }) }),
      ).pipe(maxBodySize, Effect.timeout(REQUEST_MS)),
    upload: (ticketDigest: string, resultDigest: string, size: number) =>
      Effect.suspend(() =>
        worker.upload({ payload: sign("upload", { ticketDigest, resultDigest, size }) }),
      ).pipe(
        maxBodySize,
        Effect.timeout(REQUEST_MS),
        Effect.map((r) => r.url),
      ),
    /** Intake reads the whole result before it answers, so the wait scales with `size`. */
    finalize: (envelope: Envelope, size: number) =>
      Effect.suspend(() => worker.finalize({ payload: sign("finalize", { envelope }) })).pipe(
        maxBodySize,
        Effect.timeout(transferMs(size)),
      ),
    /** A presigned GET; the body limit bounds what is read. */
    getBytes: (url: string) =>
      http.execute(HttpClientRequest.get(url)).pipe(
        Effect.flatMap((response) => response.arrayBuffer),
        Effect.map((buffer) => new Uint8Array(buffer)),
        maxBodySize,
        Effect.timeout(REQUEST_MS),
      ),
    /** A presigned PUT of exactly these bytes. */
    putBytes: (url: string, bytes: Uint8Array) =>
      http.execute(HttpClientRequest.put(url).pipe(HttpClientRequest.bodyUint8Array(bytes))).pipe(
        Effect.flatMap((response) => response.arrayBuffer),
        Effect.asVoid,
        maxBodySize,
        Effect.timeout(transferMs(bytes.length)),
      ),
  }
})

export type Coordinator = Effect.Success<ReturnType<typeof makeCoordinator>>
