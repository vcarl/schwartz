/** An in-process coordinator and object store built from the contracts' HttpApi. */
import { randomBytes, randomUUID } from "node:crypto"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type Assignment,
  type AvailableModels,
  canonicalBytes,
  digestBytes,
  digestOf,
  type EnrollmentRequest,
  type EnrollmentStatus,
  type EnrollmentStatusRequest,
  generateKeyPair,
  INTAKE_CHECKS,
  type KeyPair,
  LIMITS,
  type ModelSpec,
  type Pause,
  type RateLimited,
  RequestRefused,
  SchwartzApi,
  signObject,
  TicketNotLive,
} from "@schwartz/contracts"
import { FAKE_RUNTIME, fakeJobFile, fakeModelSpec } from "@schwartz/contracts/fixtures"
import { ByteSize, Effect, Layer } from "effect"
import { FetchHttpClient, HttpIncomingMessage, HttpRouter, HttpServer } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { loadMachine, type WorkerConfig } from "../src/index.ts"

export interface Options {
  /** Heartbeat number (1 = the first) from which the stub says the lease is gone, or once a finalize came. */
  readonly loseLeaseAt?: number | "finalize"
  readonly leaseMs?: number
  /** Called on the ticket before it is signed, to make a bad one. */
  readonly tamper?: (ticket: Record<string, unknown>) => Record<string, unknown>
  readonly signWith?: KeyPair
  readonly tamperInput?: boolean
  /** The finalize answer takes this long. */
  readonly finalizeDelayMs?: number
  /** Once the upload URL is issued, this many finalize calls fail, or this many never answer. */
  readonly finalizeOutage?: number
  readonly finalizeHangs?: number
  /** Statuses for the first input GETs, in order. */
  /** Storage answers every request with a redirect. */
  readonly storageRedirects?: boolean
  readonly inputStatuses?: ReadonlyArray<number>
  /** The model spec the ticket names, in place of the fake one. */
  readonly modelSpec?: ModelSpec
  /** The build the ticket names, in place of the fake one. */
  readonly runtimeBuild?: string
  /** The node runs the contracts before these: it has none of their paths (SPEC §6.8). */
  readonly oldNode?: boolean
  /** One input, one sample. */
  readonly single?: boolean
  /** How far the node's clock is ahead of ours. */
  readonly clockAheadMs?: number
  readonly models?: () => AvailableModels["models"]
  readonly onEnroll?: (
    request: EnrollmentRequest,
  ) => Effect.Effect<EnrollmentStatus, RequestRefused | RateLimited>
  readonly onEnrollment?: (
    request: EnrollmentStatusRequest,
  ) => Effect.Effect<EnrollmentStatus, RequestRefused>
  readonly refusePoll?: RequestRefused["reason"]
  /** The poll assigns nothing. */
  readonly idle?: () => boolean
  readonly pauses?: () => ReadonlyArray<Pause>
  /** A node of this version of the contracts from before it had `pause`. */
  readonly noPause?: boolean
  /** Intake rejects every result. */
  readonly rejects?: boolean
}

export const makeStub = (options: Options = {}) => {
  const modelSpec = options.modelSpec ?? fakeModelSpec
  const coordinator = generateKeyPair()
  const home = mkdtempSync(join(tmpdir(), "worker-test-"))
  const machine = loadMachine(home, coordinator.publicKey, true, "cpu")
  const config: WorkerConfig = {
    machine,
    home,
    crashAfter: 0,
    updates: { mode: "approve", releaseKey: null, newest: null, failed: null, commit: null },
    updateSeconds: 600,
    restartSeen: "",
    trial: false,
    // No download ever ends, and the node offers no update.
    fetch: ((url: URL | string) =>
      String(url).includes("/updates/")
        ? Promise.resolve(new Response(null, { status: 404 }))
        : new Promise(() => {})) as unknown as typeof globalThis.fetch,
    coordinatorUrl: "http://stub.test",
    coordinatorPublicKey: coordinator.publicKey,
    pollSeconds: 1,
  }

  const store = new Map<string, Uint8Array>()
  const inputs = fakeJobFile.items.slice(0, options.single ? 1 : undefined).map((item) => {
    const bytes = canonicalBytes(item.input)
    const digest = digestBytes(bytes)
    store.set(`/s3/inputs/${digest}`, options.tamperInput ? canonicalBytes({ other: 1 }) : bytes)
    return { digest, url: `http://stub.test/s3/inputs/${digest}?sig=secret` }
  })
  const iso = (ms: number) => new Date(Date.now() + ms).toISOString()
  const unsigned = {
    kind: "ticket" as const,
    node: coordinator.keyId,
    ticketId: randomUUID(),
    jobId: randomUUID(),
    workload: "eval" as const,
    modelSpecDigest: digestOf(modelSpec),
    runtimeBuild: options.runtimeBuild ?? FAKE_RUNTIME.artifactDigest,
    inputs: inputs.map((i) => i.digest),
    samples: options.single ? 1 : 2,
    maxTokens: 64,
    seeds: options.single
      ? [[1]]
      : [
          [1, 2],
          [3, 4],
        ],
    release: fakeJobFile.release,
    workerId: machine.workerId,
    machineKeyId: machine.pair.keyId,
    operatorId: randomUUID(),
    requiresAttestation: "none" as const,
    requester: "owner" as const,
    nonce: randomBytes(32).toString("base64url"),
    issuedAt: iso(0),
    acceptBy: iso(120_000),
    expiresAt: iso(3_600_000),
    coordinatorKeyId: coordinator.keyId,
  }
  const ticket = signObject(options.signWith ?? coordinator, options.tamper?.(unsigned) ?? unsigned)
  const assignment = { ticket, modelSpec, inputs } as unknown as Assignment

  /** Every request the worker signed, in order. */
  const requests: Array<{ readonly kind: string; readonly body: Record<string, unknown> }> = []
  /** What it said about its updates (SPEC §6.9), and when. */
  const updateStatuses: Array<{ readonly at: number; readonly body: unknown }> = []
  const uploads = new Map<string, Uint8Array>()
  let heartbeats = 0
  /** Per kind of API call: how many next calls fail like a dropped connection, or never answer. */
  const failures = new Map<string, number>()
  const hangs = new Map<string, number>()
  let putFailures = 0
  const inputStatuses = [...(options.inputStatuses ?? [])]
  const take = (m: Map<string, number>, kind: string) => {
    const n = m.get(kind) ?? 0
    if (n > 0) m.set(kind, n - 1)
    return n > 0
  }
  const leaseMs = options.leaseMs ?? 60_000

  const Handlers = HttpApiBuilder.group(SchwartzApi, "worker", (handlers) =>
    handlers
      .handle("enroll", ({ payload }) => {
        requests.push({ kind: "enroll", body: payload })
        return options.onEnroll?.(payload) ?? Effect.die("unused")
      })
      .handle("enrollment", ({ payload }) => {
        requests.push({ kind: "enrollment", body: payload })
        return options.onEnrollment?.(payload) ?? Effect.die("unused")
      })
      .handle("models", ({ payload }) => {
        requests.push({ kind: "models", body: payload })
        return Effect.succeed({ models: options.models?.() ?? [] })
      })
      .handle("poll", ({ payload }) => {
        requests.push({ kind: "poll", body: payload })
        if (options.refusePoll)
          return Effect.fail(new RequestRefused({ reason: options.refusePoll }))
        return Effect.succeed({ assignment: options.idle?.() ? null : assignment })
      })
      .handle("pause", ({ payload }) => {
        requests.push({ kind: "pause", body: payload })
        return Effect.succeed({ pauses: options.pauses?.() ?? [] })
      })
      .handle("heartbeat", ({ payload }) => {
        requests.push({ kind: "heartbeat", body: payload })
        heartbeats += 1
        const { loseLeaseAt = Number.POSITIVE_INFINITY } = options
        const lost =
          loseLeaseAt === "finalize"
            ? requests.some((r) => r.kind === "finalize")
            : heartbeats >= loseLeaseAt
        return lost
          ? Effect.fail(new TicketNotLive({ reason: "ended" }))
          : Effect.succeed({ leaseExpiresAt: iso(leaseMs) })
      })
      .handle("release", ({ payload }) => {
        requests.push({ kind: "release", body: payload })
        return Effect.void
      })
      .handle("upload", ({ payload }) => {
        requests.push({ kind: "upload", body: payload })
        if (options.finalizeOutage) failures.set("finalize", options.finalizeOutage)
        if (options.finalizeHangs) hangs.set("finalize", options.finalizeHangs)
        return Effect.succeed({ url: "http://stub.test/s3/incoming/x" })
      })
      .handle("finalize", ({ payload }) => {
        requests.push({ kind: "finalize", body: payload })
        return Effect.sleep(options.finalizeDelayMs ?? 0).pipe(
          Effect.as(
            signObject(coordinator, {
              kind: "receipt" as const,
              resultDigest: payload.envelope.resultDigest,
              ticketDigest: payload.envelope.ticketDigest,
              verdict: options.rejects ? ("rejected" as const) : ("accepted" as const),
              checks: [...INTAKE_CHECKS],
              failedCheck: options.rejects ? ("runtime" as const) : null,
              reason: options.rejects ? "another build" : null,
              requester: "owner" as const,
              receivedAt: iso(0),
              logIndex: 1,
              coordinatorKeyId: coordinator.keyId,
            }),
          ),
        )
      }),
  )
  const { handler } = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(SchwartzApi).pipe(
      Layer.provide(Handlers),
      Layer.provide(HttpServer.layerServices),
      Layer.provideMerge(
        Layer.succeed(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(LIMITS.bodyBytes)),
      ),
    ),
    { disableLogger: true },
  )

  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init)
    const { pathname } = new URL(request.url)
    if (pathname.startsWith("/s3/")) {
      if (options.storageRedirects)
        return new Response(null, { status: 307, headers: { location: "http://127.0.0.1/" } })
      if (request.method === "PUT") {
        if (putFailures > 0) {
          putFailures -= 1
          return new Response(null, { status: 403 })
        }
        uploads.set(pathname, new Uint8Array(await request.arrayBuffer()))
        return new Response(null, { status: 200 })
      }
      const status = inputStatuses.shift()
      if (status !== undefined) return new Response(null, { status })
      const found = store.get(pathname)
      return found === undefined
        ? new Response(null, { status: 404 })
        : new Response(new Uint8Array(found))
    }
    if (pathname === "/updates/status") {
      updateStatuses.push({ at: Date.now(), body: await request.json() })
      return new Response(null, { status: 204 })
    }
    if (options.oldNode && pathname !== "/") return new Response(null, { status: 404 })
    const kind = pathname.split("/").at(-1) ?? ""
    if (options.noPause && kind === "pause") {
      requests.push({ kind, body: {} })
      return new Response(null, { status: 404 })
    }
    if (take(hangs, kind)) return new Promise<Response>(() => {})
    if (take(failures, kind)) throw new TypeError("fetch failed")
    const response = await handler(request)
    const headers = new Headers(response.headers)
    headers.set("date", new Date(Date.now() + (options.clockAheadMs ?? 0)).toUTCString())
    return new Response(response.body, { status: response.status, headers })
  }

  return {
    config,
    coordinator,
    ticket,
    requests,
    updateStatuses,
    uploads,
    kinds: () => requests.map((r) => r.kind),
    /** The next `n` calls of this kind fail like a dropped connection. */
    fail: (kind: string, n: number) => {
      failures.set(kind, n)
    },
    /** The next `n` calls of this kind never get an answer. */
    hang: (kind: string, n: number) => {
      hangs.set(kind, n)
    },
    /** The next `n` result uploads are refused, as an expired URL would be. */
    expireUploadUrls: (n: number) => {
      putFailures = n
    },
    client: FetchHttpClient.layer.pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch as typeof globalThis.fetch)),
    ),
  }
}
