/** The coordinator client, and the two kinds of plain HTTP a worker does with presigned URLs. */
import {
  type Envelope,
  LIMITS,
  SchwartzApi,
  type UpdateStatusRequest,
  UpdatesApi,
} from "@schwartz/contracts"
import { ByteSize, type Cause, Data, Effect } from "effect"
import {
  HttpClient,
  type HttpClientError,
  HttpClientRequest,
  HttpIncomingMessage,
} from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { advertisement, type Machine, signRequest } from "./machine.ts"
import { isAddressRefused } from "./network.ts"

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

/** The node has no such path: it runs an older version of the contracts (SPEC §6.8). */
export const isOldNode = (e: { readonly _tag: string }): boolean =>
  (e as { response?: { status: number } }).response?.status === 404

export const oldNodeAdvice = (coordinatorUrl: string): string =>
  `The node at ${new URL(coordinatorUrl).host} does not know this version of the worker, so this machine gets no work. The node is probably older: ask its owner to update it.`

/** A presigned GET or PUT that failed. `host` is all of the URL that is ever logged or sent. */
export class StorageFailure extends Data.TaggedError("StorageFailure")<{
  readonly host: string
  readonly status: number | null
  readonly detail: string
}> {
  /**
   * Asking again for the same URL will not help: a 4xx (a wrong endpoint, an expired URL), a
   * redirect, which we never follow, or an address we do not connect to (SPEC §5.2).
   */
  get refused(): boolean {
    return (
      this.detail === "AddressRefused" ||
      (this.status !== null && this.status >= 300 && this.status < 500)
    )
  }
}

const storageFailure = (url: string) => (e: HttpClientError.HttpClientError | Cause.TimeoutError) =>
  new StorageFailure({
    host: URL.canParse(url) ? new URL(url).host : "unknown host",
    status: e._tag === "HttpClientError" ? (e.response?.status ?? null) : null,
    detail: isAddressRefused(e) ? "AddressRefused" : e._tag,
  })

const describe = (e: { readonly _tag: string }): string => {
  const x = e as {
    response?: { status: number }
    host?: string
    status?: number | null
    detail?: string
  }
  const status = x.status ?? x.response?.status
  return `${x.detail === "AddressRefused" ? x.detail : e._tag}${status ? ` HTTP ${status}` : ""}${x.host ? ` on ${x.host}` : ""}`
}

/**
 * Retries with backoff (250 ms doubling to 15 s), logging each retry to stderr, until the
 * coordinator answers for good, `stopOn` says the failure is permanent, or the clock reaches
 * `deadline` (SPEC §5.5: a worker keeps retrying until the lease is declared over or the ticket
 * reaches its hard expiry).
 */
export const retried = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>,
  deadline: number,
  op: string,
  stopOn: (e: E) => boolean = () => false,
  delayMs = 250,
): Effect.Effect<A, E, R> =>
  effect.pipe(
    Effect.catch((e) =>
      isFinal(e) || stopOn(e) || Date.now() + delayMs >= deadline
        ? Effect.fail(e)
        : Effect.logWarning(`${op} failed (${describe(e)}); retrying in ${delayMs} ms`).pipe(
            Effect.andThen(Effect.sleep(delayMs)),
            Effect.andThen(
              retried(effect, deadline, op, stopOn, Math.min(delayMs * 2, MAX_BACKOFF_MS)),
            ),
          ),
    ),
  )

export const makeCoordinator = Effect.fn("makeCoordinator")(function* (
  machine: Machine,
  baseUrl: string,
  runtimeBuild: string,
  modelSpecs: () => ReadonlyArray<string>,
) {
  const { worker } = yield* HttpApiClient.make(SchwartzApi, { baseUrl })
  const { updates } = yield* HttpApiClient.make(UpdatesApi, { baseUrl })
  const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk)
  const sign = <const K extends string, F extends object>(kind: K, fields: F) =>
    signRequest(machine, kind, fields)

  return {
    poll: Effect.suspend(() =>
      worker.poll({
        payload: sign("poll", {
          advertisement: advertisement(machine, runtimeBuild, modelSpecs()),
        }),
      }),
    ).pipe(
      maxBodySize,
      Effect.timeout(REQUEST_MS),
      Effect.map((r) => r.assignment),
    ),
    /** The models for which the node pauses this machine, as its tickets kept failing (SPEC §4.6). */
    pauses: Effect.suspend(() => worker.pause({ payload: sign("pause", {}) })).pipe(
      maxBodySize,
      Effect.timeout(REQUEST_MS),
      Effect.map((r) => r.pauses),
      // An older node pauses nobody.
      Effect.catchIf(isOldNode, () => Effect.succeed([])),
    ),
    /** SPEC §6.9. Only for people to see, so a failure does not matter. */
    updateStatus: (status: Pick<UpdateStatusRequest, "commit" | "mode" | "state">) =>
      Effect.suspend(() => updates.status({ payload: sign("update-status", status) })).pipe(
        maxBodySize,
        Effect.timeout(REQUEST_MS),
        Effect.ignore,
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
        Effect.mapError(storageFailure(url)),
      ),
    /** A presigned PUT of exactly these bytes. */
    putBytes: (url: string, bytes: Uint8Array) =>
      http.execute(HttpClientRequest.put(url).pipe(HttpClientRequest.bodyUint8Array(bytes))).pipe(
        Effect.flatMap((response) => response.arrayBuffer),
        Effect.asVoid,
        maxBodySize,
        Effect.timeout(transferMs(bytes.length)),
        Effect.mapError(storageFailure(url)),
      ),
  }
})

export type Coordinator = Effect.Success<ReturnType<typeof makeCoordinator>>
