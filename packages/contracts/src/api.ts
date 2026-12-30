/** The worker HttpApi: every request is an object signed by the machine key (SPEC §6.8). */
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api"
import { Advertisement, EnrollmentRequest, EnrollmentStatus } from "./enrollment.ts"
import { ModelSpec, SourcedModel } from "./model-spec.ts"
import {
  Count,
  Digest,
  KeyId,
  LIMITS,
  ListOf,
  PositiveInt,
  RateLimited,
  Signature,
  Text,
  Timestamp,
} from "./primitives.ts"
import { Envelope } from "./result.ts"
import { Pause, Receipt, Ticket } from "./ticket.ts"
import { UpdateStatusRequest } from "./update.ts"

/** The coordinator refuses a request signed further than this from its own clock. */
export const MAX_CLOCK_SKEW_MS = 60_000

const request = <const K extends string, F extends Schema.Struct.Fields>(kind: K, fields: F) =>
  Schema.Struct({
    kind: Schema.Literal(kind),
    node: KeyId,
    machineKeyId: KeyId,
    signedAt: Timestamp,
    ...fields,
    signature: Signature,
  })

/** Asks how this key's latest enrollment stands. */
export const EnrollmentStatusRequest = request("enrollment", {})
export type EnrollmentStatusRequest = typeof EnrollmentStatusRequest.Type
/** Which model specs could this worker serve on these builds? For choosing what to download. */
export const ModelsRequest = request("models", { runtimeBuilds: ListOf(Digest, 64) })
export type ModelsRequest = typeof ModelsRequest.Type
/** Does the node pause this worker? For a worker whose poll gave nothing. */
export const PauseRequest = request("pause", {})
export type PauseRequest = typeof PauseRequest.Type
export const PollRequest = request("poll", { advertisement: Advertisement })
export type PollRequest = typeof PollRequest.Type
export const HeartbeatRequest = request("heartbeat", { ticketDigest: Digest, progress: Count })
export type HeartbeatRequest = typeof HeartbeatRequest.Type
export const ReleaseRequest = request("release", { ticketDigest: Digest, reason: Text(1_000) })
export type ReleaseRequest = typeof ReleaseRequest.Type
export const UploadRequest = request("upload", {
  ticketDigest: Digest,
  resultDigest: Digest,
  size: PositiveInt.check(Schema.isLessThanOrEqualTo(LIMITS.resultBytes)),
})
export type UploadRequest = typeof UploadRequest.Type
export const FinalizeRequest = request("finalize", { envelope: Envelope })
export type FinalizeRequest = typeof FinalizeRequest.Type

const PresignedUrl = Schema.String.check(
  Schema.isMaxLength(4_096),
  Schema.isPattern(/^https?:\/\/\S+$/),
)

/** A ticket and what it takes to run it. `inputs` is in the ticket's order. */
export const Assignment = Schema.Struct({
  ticket: Ticket,
  modelSpec: ModelSpec,
  inputs: ListOf(Schema.Struct({ digest: Digest, url: PresignedUrl }), LIMITS.inputs),
})
export type Assignment = typeof Assignment.Type

/** The model specs a worker could serve, newest first. A model's digest is `digestOf(modelSpec)`. */
export const AvailableModels = Schema.Struct({
  models: ListOf(SourcedModel, 1_000),
})
export type AvailableModels = typeof AvailableModels.Type

/**
 * The request did not come from an enrolled key in good standing, for this node, now; or it asks to
 * upload more than its ticket can need (`too-large`).
 */
export class RequestRefused extends Schema.TaggedError<RequestRefused>()(
  "RequestRefused",
  {
    reason: Schema.Literals([
      "bad-signature",
      "unknown-key",
      "revoked-key",
      "wrong-node",
      "clock-skew",
      "too-large",
    ]),
  },
  { httpApiStatus: 403 },
) {}

/** The ticket is unknown, another worker's, or ended. The worker drops it and polls again. */
export class TicketNotLive extends Schema.TaggedError<TicketNotLive>()(
  "TicketNotLive",
  { reason: Schema.Literals(["unknown", "expired", "ended"]) },
  { httpApiStatus: 409 },
) {}

const errors = [RequestRefused, TicketNotLive] as const

export const WorkerGroup = HttpApiGroup.make("worker")
  .add(
    /**
     * Send it once: a second request with the same token voids the enrollment (SPEC §4.3). If the
     * answer is lost, ask `enrollment`, which refuses with `unknown-key` if this never arrived.
     */
    HttpApiEndpoint.post("enroll", "/enroll", {
      payload: EnrollmentRequest,
      success: EnrollmentStatus,
      error: [RequestRefused, RateLimited],
    }),
    HttpApiEndpoint.post("enrollment", "/enrollment", {
      payload: EnrollmentStatusRequest,
      success: EnrollmentStatus,
      error: RequestRefused,
    }),
    HttpApiEndpoint.post("models", "/models", {
      payload: ModelsRequest,
      success: AvailableModels,
      error: RequestRefused,
    }),
    HttpApiEndpoint.post("poll", "/poll", {
      payload: PollRequest,
      success: Schema.Struct({ assignment: Schema.NullOr(Assignment) }),
      error: RequestRefused,
    }),
    /** Newer than the rest of this version: a node without it answers 404, and pauses nobody. */
    HttpApiEndpoint.post("pause", "/pause", {
      payload: PauseRequest,
      success: Schema.Struct({ pause: Schema.NullOr(Pause) }),
      error: RequestRefused,
    }),
    HttpApiEndpoint.post("heartbeat", "/heartbeat", {
      payload: HeartbeatRequest,
      success: Schema.Struct({ leaseExpiresAt: Timestamp }),
      error: errors,
    }),
    HttpApiEndpoint.post("release", "/release", {
      payload: ReleaseRequest,
      success: HttpApiSchema.NoContent,
      error: errors,
    }),
    HttpApiEndpoint.post("upload", "/upload", {
      payload: UploadRequest,
      success: Schema.Struct({ url: PresignedUrl }),
      error: errors,
    }),
    HttpApiEndpoint.post("finalize", "/finalize", {
      payload: FinalizeRequest,
      success: Receipt,
      error: errors,
    }),
  )
  // The version of these contracts (SPEC §6.8). Raise it with any change that a worker or a node of
  // the version before would misunderstand; the coordinator answers older paths with a refusal.
  .prefix("/v2/worker")

/**
 * Unknown fields are refused on both sides. The body limit belongs to the server and client:
 * provide `HttpIncomingMessage.MaxBodySize` with `ByteSize.bytes(LIMITS.bodyBytes)`.
 */
export const SchwartzApi = HttpApi.make("schwartz")
  .add(WorkerGroup)
  .annotate(HttpApi.ParseOptions, { onExcessProperty: "error" })

/** Apart from the API above and its version, and frozen (SPEC §6.9). The node serves files there too. */
export const UpdatesApi = HttpApi.make("schwartz-updates")
  .add(
    HttpApiGroup.make("updates")
      .add(
        HttpApiEndpoint.post("status", "/status", {
          payload: UpdateStatusRequest,
          success: HttpApiSchema.NoContent,
          error: RequestRefused,
        }),
      )
      .prefix("/updates"),
  )
  .annotate(HttpApi.ParseOptions, { onExcessProperty: "error" })
