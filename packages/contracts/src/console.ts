/**
 * The console HttpApi (SPEC §5.1, §9.2): what a signed-in operator or the owner may see and do.
 * A browser loads this file, so it must not reach a `node:` module.
 */
import { Context, Schema } from "effect"
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  HttpApiSecurity,
} from "effect/http-api"
import {
  AttestationTier,
  CommitId,
  Count,
  Digest,
  FingerprintWords,
  Handle,
  HardwareProfile,
  Label,
  Platform,
  PositiveInt,
  RateLimited,
  Text,
  Timestamp,
  Token,
  UpdateMode,
  UpdateState,
  Uuid,
  WorkerId,
} from "./primitives.ts"
import { IntakeCheck, Pause, ReleaseRef } from "./ticket.ts"
import { Purpose, UsageCounts } from "./usage.ts"

export { RateLimited } from "./primitives.ts"

export const Role = Schema.Literals(["owner", "operator"])
export type Role = typeof Role.Type

export const Session = Schema.Struct({ handle: Handle, role: Role })
export type Session = typeof Session.Type

/**
 * WebAuthn's own JSON: what `PublicKeyCredential.parseCreationOptionsFromJSON` and
 * `parseRequestOptionsFromJSON` take, and what a credential's `toJSON()` gives. Browsers add
 * fields to it, so it is not decoded strictly here; the coordinator verifies what it reads.
 */
export const WebAuthnJson = Schema.JsonObject
export type WebAuthnJson = typeof WebAuthnJson.Type
const Options = Schema.Struct({ options: WebAuthnJson })
const Response = Schema.Struct({ response: WebAuthnJson })

/** Why a machine that asked to join did not become a worker. */
export const EnrollmentEnd = Schema.Literals([
  /** Nobody confirmed it in time. */
  "expired",
  "discarded",
  /** A second request came with its token: somebody else may have seen the command (SPEC §4.3). */
  "token-reused",
])
export type EnrollmentEnd = typeof EnrollmentEnd.Type

/**
 * A machine that asked to join: it waits for its operator, or stopped waiting in the last ten
 * minutes without becoming a worker (SPEC §4.3).
 */
export const PendingEnrollment = Schema.Struct({
  enrollmentId: Uuid,
  fingerprintWords: FingerprintWords,
  platform: Platform,
  hardwareProfile: HardwareProfile,
  hardwareClass: Label(128),
  attestationTier: AttestationTier,
  /** Where the request came from on the network. */
  address: Label(64),
  requestedAt: Timestamp,
  /** No event marks this moment: ask for the list again when it comes. */
  expiresAt: Timestamp,
  /** Both null while it waits, both set once it no longer can be confirmed. */
  endedAt: Schema.NullOr(Timestamp),
  endedReason: Schema.NullOr(EnrollmentEnd),
})
export type PendingEnrollment = typeof PendingEnrollment.Type

/** `name` is null for a digest that is not a model spec of this node. */
const ModelRef = Schema.Struct({ digest: Digest, name: Schema.NullOr(Label(128)) })

export const WorkerSummary = Schema.Struct({
  workerId: WorkerId,
  operatorHandle: Handle,
  platform: Platform,
  hardwareProfile: HardwareProfile,
  hardwareClass: Label(128),
  attestationTier: AttestationTier,
  enrolledAt: Timestamp,
  /** Its last signed request. Null before the first. */
  lastSeenAt: Schema.NullOr(Timestamp),
  /** Set while it gets no new ticket; it finishes the one it holds (SPEC §8.1). */
  drainedAt: Schema.NullOr(Timestamp),
  /** Who drained it. Null exactly when `drainedAt` is. */
  drainedBy: Schema.NullOr(Handle),
  /**
   * The model specs for which it gets no new ticket now, because its last `failures` ones all ended
   * without an accepted result (SPEC §4.6). Each ends by itself at `until`, which no event marks, and
   * all of them with `resume`.
   */
  pauses: Schema.Array(Pause),
  revokedAt: Schema.NullOr(Timestamp),
  /** The current one (SPEC §6.5). Null before the first poll. */
  advertisement: Schema.NullOr(
    Schema.Struct({
      status: Schema.Literals(["online", "draining", "offline"]),
      region: Label(2),
      runtimeBuilds: Schema.Array(Digest),
      models: Schema.Array(ModelRef),
      maxMemoryForJobs: PositiveInt,
      signedAt: Timestamp,
    }),
  ),
  currentTicket: Schema.NullOr(
    Schema.Struct({
      ticketId: Uuid,
      model: ModelRef,
      /** Executions done, and how many the ticket asks for. */
      progress: Count,
      executions: PositiveInt,
      issuedAt: Timestamp,
      leaseExpiresAt: Timestamp,
    }),
  ),
  /** What the machine last said about its updates (SPEC §4.16). Null if it never has. */
  update: Schema.NullOr(
    Schema.Struct({
      commit: Schema.NullOr(CommitId),
      mode: UpdateMode,
      state: UpdateState,
      signedAt: Timestamp,
    }),
  ),
  /** Tickets that ended in the last 30 days. */
  last30Days: Schema.Struct({ accepted: Count, rejected: Count, expired: Count }),
})
export type WorkerSummary = typeof WorkerSummary.Type

/**
 * A worker the coordinator has not heard from for this long is offline: three polls (SPEC §8.2). A
 * worker with a ticket is heard more often, since it sends heartbeats.
 */
export const OFFLINE_AFTER_MS = 90_000

/** One ticket and its receipt. Has no `purpose`: it would reveal canaries (SPEC §6.7). */
export const TicketSummary = Schema.Struct({
  ticketId: Uuid,
  jobId: Uuid,
  attempt: PositiveInt,
  workerId: WorkerId,
  operatorHandle: Handle,
  hardwareClass: Label(128),
  model: ModelRef,
  executions: PositiveInt,
  state: Schema.Literals(["live", "accepted", "rejected", "expired", "released", "cancelled"]),
  issuedAt: Timestamp,
  endedAt: Schema.NullOr(Timestamp),
  receipt: Schema.NullOr(
    Schema.Struct({
      verdict: Schema.Literals(["accepted", "rejected"]),
      failedCheck: Schema.NullOr(IntakeCheck),
      /** Null when accepted, and always null for an operator. */
      reason: Schema.NullOr(Text(1_000)),
      resultDigest: Digest,
      receivedAt: Timestamp,
      logIndex: Count,
    }),
  ),
})
export type TicketSummary = typeof TicketSummary.Type

/** For the owner only. */
export const JobSummary = Schema.Struct({
  jobId: Uuid,
  requesterReference: Label(128),
  purpose: Purpose,
  model: ModelRef,
  release: ReleaseRef,
  executions: PositiveInt,
  /** `abandoned` ran out of attempts and waits for `requeueJob` (SPEC §4.6). */
  state: Schema.Literals(["queued", "leased", "accepted", "abandoned"]),
  attempts: Count,
  attemptLimit: PositiveInt,
  queuedAt: Timestamp,
  /**
   * What a queued job waits for, or why an abandoned one cannot be queued again (SPEC §8.2). Null
   * otherwise. It counts workers and names none.
   */
  reason: Schema.NullOr(Text(500)),
})
export type JobSummary = typeof JobSummary.Type

/**
 * For the owner only: the usage records of the last 30 days, by worker and outcome (SPEC §6.7).
 * The worker's counts and the node's stay apart, and a sum with an unknown term is null.
 */
export const UsageSummary = Schema.Struct({
  operatorHandle: Handle,
  workerId: WorkerId,
  outcome: Schema.Literals([
    "accepted",
    "rejected",
    "expired",
    "released",
    "cancelled",
    "withdrawn",
  ]),
  tickets: PositiveInt,
  executionsRequested: Count,
  executionsCompleted: Schema.NullOr(Count),
  workerCounts: UsageCounts,
  nodeCounts: UsageCounts,
})
export type UsageSummary = typeof UsageSummary.Type

/** Ask for this view again. Sent when it changed for this session, never with the data. */
export const ConsoleEvent = Schema.Struct({
  view: Schema.Literals(["enrollments", "workers", "tickets", "jobs", "usage"]),
})
export type ConsoleEvent = typeof ConsoleEvent.Type

/** No session, or it ended. */
export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  "Unauthorized",
  {},
  { httpApiStatus: 401 },
) {}

export class Forbidden extends Schema.TaggedError<Forbidden>()(
  "Forbidden",
  { reason: Schema.Literals(["bad-origin", "owner-only"]) },
  { httpApiStatus: 403 },
) {}

/** No such thing, or it belongs to another operator. The two are not told apart. */
export class NotFound extends Schema.TaggedError<NotFound>()(
  "NotFound",
  {},
  { httpApiStatus: 404 },
) {}

/** The passkey ceremony did not succeed. Ask for new options to try again. */
export class CeremonyFailed extends Schema.TaggedError<CeremonyFailed>()(
  "CeremonyFailed",
  {
    reason: Schema.Literals([
      /** Unknown, used, older than five minutes, or for something else. */
      "bad-challenge",
      "unknown-passkey",
      "not-verified",
    ]),
  },
  { httpApiStatus: 400 },
) {}

/** Unknown, used or expired. Nothing says which. */
export class InviteRefused extends Schema.TaggedError<InviteRefused>()(
  "InviteRefused",
  {},
  { httpApiStatus: 403 },
) {}

export class Conflict extends Schema.TaggedError<Conflict>()(
  "Conflict",
  {
    reason: Schema.Literals([
      "handle-taken",
      /** The invite adds a passkey to an account that has another handle. */
      "other-handle",
      "passkey-registered",
      /** This machine key already belongs to a worker. */
      "already-enrolled",
      /** The machine is one that no longer waits: why it does not. */
      ...EnrollmentEnd.literals,
      "worker-revoked",
      /** Only a job that ran out of attempts can be queued again. */
      "job-not-abandoned",
    ]),
  },
  { httpApiStatus: 409 },
) {}

/** Refuses a state-changing request whose `Origin` is not the console's. */
export class SameOrigin extends HttpApiMiddleware.Service<SameOrigin>()(
  "@schwartz/contracts/SameOrigin",
  { error: Forbidden },
) {}

/** Who is asking. The server fills it in from the session cookie. */
export class CurrentOperator extends Context.Service<
  CurrentOperator,
  Session & { readonly operatorId: string }
>()("@schwartz/contracts/CurrentOperator") {}

/** The cookie is HttpOnly: a browser sends it by itself, and the console never reads it. */
export class SignedIn extends HttpApiMiddleware.Service<SignedIn, { provides: CurrentOperator }>()(
  "@schwartz/contracts/SignedIn",
  {
    error: Unauthorized,
    security: { session: HttpApiSecurity.apiKey({ key: "session", in: "cookie" }) },
  },
) {}

const enrollment = { params: { enrollmentId: Uuid } }
const worker = { params: { workerId: WorkerId } }

/** What a visitor without a session may call. */
const Open = HttpApiGroup.make("access")
  .add(
    HttpApiEndpoint.post("signUpOptions", "/sign-up/options", {
      payload: Schema.Struct({ invite: Token, handle: Handle }),
      success: Options,
      error: [InviteRefused, Conflict, RateLimited],
    }),
    /**
     * Creates the account under the handle its options were asked for, and signs it in. An invite
     * for an existing account adds the passkey to that account instead (SPEC §4.3).
     */
    HttpApiEndpoint.post("signUp", "/sign-up", {
      payload: Schema.Struct({ invite: Token, response: WebAuthnJson }),
      success: Session,
      error: [InviteRefused, CeremonyFailed, Conflict, RateLimited],
    }),
    HttpApiEndpoint.post("signInOptions", "/sign-in/options", {
      success: Options,
      error: RateLimited,
    }),
    HttpApiEndpoint.post("signIn", "/sign-in", {
      payload: Response,
      success: Session,
      error: [CeremonyFailed, RateLimited],
    }),
    /** Succeeds without a session too. */
    HttpApiEndpoint.post("signOut", "/sign-out", { success: HttpApiSchema.NoContent }),
  )
  .middleware(SameOrigin)
  .prefix("/v1/console")

const SignedInGroup = HttpApiGroup.make("console")
  .add(
    HttpApiEndpoint.get("session", "/session", { success: Session }),
    /** The whole command line to run on the machine. The token in it is shown only here. */
    HttpApiEndpoint.post("createEnrollmentToken", "/enrollment-tokens", {
      success: Schema.Struct({ command: Text(4_096), expiresAt: Timestamp }),
    }),
    HttpApiEndpoint.get("enrollments", "/enrollments", {
      success: Schema.Array(PendingEnrollment),
    }),
    /** The assertion these options lead to confirms this enrollment and nothing else. */
    HttpApiEndpoint.post("confirmOptions", "/enrollments/:enrollmentId/confirm/options", {
      ...enrollment,
      success: Options,
      error: [NotFound, Conflict],
    }),
    HttpApiEndpoint.post("confirm", "/enrollments/:enrollmentId/confirm", {
      ...enrollment,
      payload: Response,
      success: HttpApiSchema.NoContent,
      error: [NotFound, CeremonyFailed, Conflict],
    }),
    HttpApiEndpoint.post("discard", "/enrollments/:enrollmentId/discard", {
      ...enrollment,
      success: HttpApiSchema.NoContent,
      error: [NotFound, Conflict],
    }),
    /** An operator's own workers; every worker for the owner. Revoked ones too. */
    HttpApiEndpoint.get("workers", "/workers", { success: Schema.Array(WorkerSummary) }),
    /** An operator's own workers, any for the owner. The owner's drain replaces an operator's. */
    HttpApiEndpoint.post("drain", "/workers/:workerId/drain", {
      ...worker,
      success: HttpApiSchema.NoContent,
      error: [NotFound, Conflict],
    }),
    /**
     * Ends a drain and all `pauses`. Refuses an operator with `owner-only` when the owner drained the
     * worker.
     */
    HttpApiEndpoint.post("resume", "/workers/:workerId/resume", {
      ...worker,
      success: HttpApiSchema.NoContent,
      error: [Forbidden, NotFound, Conflict],
    }),
    /** The owner may revoke any worker, an operator their own. */
    HttpApiEndpoint.post("revokeOptions", "/workers/:workerId/revoke/options", {
      ...worker,
      success: Options,
      error: [NotFound, Conflict],
    }),
    HttpApiEndpoint.post("revoke", "/workers/:workerId/revoke", {
      ...worker,
      payload: Response,
      success: HttpApiSchema.NoContent,
      error: [NotFound, CeremonyFailed, Conflict],
    }),
    /** The newest 200, of an operator's own workers; of every worker for the owner. */
    HttpApiEndpoint.get("tickets", "/tickets", { success: Schema.Array(TicketSummary) }),
    /** Owner only: the newest 200. */
    HttpApiEndpoint.get("jobs", "/jobs", {
      success: Schema.Array(JobSummary),
      error: Forbidden,
    }),
    /** Owner only. Gives the job five more attempts (SPEC §4.6). */
    HttpApiEndpoint.post("requeueJob", "/jobs/:jobId/requeue", {
      params: { jobId: Uuid },
      success: HttpApiSchema.NoContent,
      error: [Forbidden, NotFound, Conflict],
    }),
    /** Owner only. */
    HttpApiEndpoint.get("usage", "/usage", {
      success: Schema.Array(UsageSummary),
      error: Forbidden,
    }),
    /** Owner only, and always for an operator: an owner's invite needs the command line (§4.2). */
    HttpApiEndpoint.post("createInvite", "/invites", {
      success: Schema.Struct({ invite: Token, expiresAt: Timestamp }),
      error: Forbidden,
    }),
    /** One stream per session (SPEC §9.2). Read every view again after connecting. */
    HttpApiEndpoint.get("events", "/events", {
      success: HttpApiSchema.StreamSse({ data: ConsoleEvent, keepAlive: "15 seconds" }),
    }),
  )
  .middleware(SignedIn)
  .middleware(SameOrigin)
  .prefix("/v1/console")

/** Unknown fields are refused on both sides, except inside `WebAuthnJson`. */
export const ConsoleApi = HttpApi.make("schwartz-console")
  .add(Open, SignedInGroup)
  .annotate(HttpApi.ParseOptions, { onExcessProperty: "error" })
