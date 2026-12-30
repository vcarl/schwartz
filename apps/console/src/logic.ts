/** Pure helpers behind the pages, kept apart so vitest can run them without a browser. */
import {
  OFFLINE_AFTER_MS,
  type Session,
  type UsageSummary,
  type WorkerSummary,
} from "@schwartz/contracts/console"

const reason = (e: { readonly reason?: unknown }) => String(e.reason)

/** What happened to a machine that no longer waits, and what to do (SPEC §4.3). */
export const ENDED: Record<string, string> = {
  expired:
    "Nobody confirmed this machine in time, so it was not added. Run `schwartz-worker join` again, and press Add machine for a new command.",
  discarded:
    "This machine was discarded and not added. Press Add machine if you want to add it again.",
  "token-reused":
    "Warning: someone else used your command, so nothing was added. Press Add machine for a new command, and be careful where you paste it.",
}

const CONFLICTS: Record<string, string> = {
  ...ENDED,
  "handle-taken": "That handle is taken. Pick another.",
  "other-handle": "This invite is for an existing account. Enter that account's handle.",
  "passkey-registered": "This passkey is already registered to an account.",
  "already-enrolled": "This machine is already enrolled.",
  "worker-revoked": "That worker is revoked and cannot change.",
  "job-not-abandoned": "Only a job that ran out of attempts can be queued again.",
}

const CEREMONIES: Record<string, string> = {
  "bad-challenge": "The passkey prompt expired. Try again.",
  "unknown-passkey": "That passkey is not registered here.",
  "not-verified": "The passkey could not be verified. Try again.",
}

/** Words for an error a request can fail with (contracts' console errors) or a passkey prompt. */
export const describeError = (e: unknown): string => {
  if (typeof e === "object" && e !== null) {
    const tagged = e as {
      readonly _tag?: unknown
      readonly reason?: unknown
      readonly name?: unknown
    }
    switch (tagged._tag) {
      case "Unauthorized":
        return "Your session ended. Sign in again."
      case "Forbidden":
        return reason(tagged) === "owner-only"
          ? "Only the owner may do that; the owner paused this machine."
          : "The request came from the wrong origin."
      case "NotFound":
        return "That does not exist any more, or it is not yours."
      case "CeremonyFailed":
        return CEREMONIES[reason(tagged)] ?? "The passkey step failed."
      case "InviteRefused":
        return "This invite is not valid: it may be used or expired. Ask for a new one."
      case "Conflict":
        return CONFLICTS[reason(tagged)] ?? "That conflicts with the current state."
      case "RateLimited":
        return "Too many tries. Wait a minute and try again."
    }
    if (tagged.name === "NotAllowedError" || tagged.name === "AbortError")
      return "The passkey prompt was cancelled or timed out."
  }
  return "Something went wrong. Check the connection and try again."
}

export const isUnauthorized = (e: unknown): boolean =>
  typeof e === "object" && e !== null && (e as { _tag?: unknown })._tag === "Unauthorized"

/** The invite token in `#/sign-up/<token>`, or null. */
export const inviteFromHash = (hash: string): string | null =>
  /^#\/sign-up\/([A-Za-z0-9_-]+)$/.exec(hash)?.[1] ?? null

export const inviteLink = (origin: string, token: string): string => `${origin}/#/sign-up/${token}`

/** "in 9 min", "in 40 s" or "expired". */
export const remaining = (expiresAt: string, now: number): string => {
  const s = Math.floor((Date.parse(expiresAt) - now) / 1000)
  if (s <= 0) return "expired"
  return s >= 90 ? `in ${Math.round(s / 60)} min` : `in ${s} s`
}

/** "just now", "5 min ago", "3 h ago", "2 d ago" or "never". */
export const ago = (at: string | null, now: number): string => {
  if (at === null) return "never"
  const s = Math.max(0, Math.floor((now - Date.parse(at)) / 1000))
  if (s < 45) return "just now"
  if (s < 5400) return `${Math.round(s / 60)} min ago`
  if (s < 129_600) return `${Math.round(s / 3600)} h ago`
  return `${Math.round(s / 86_400)} d ago`
}

export type WorkerState = "revoked" | "draining" | "drained" | "online" | "offline" | "waiting"

/**
 * SPEC §8.1: a drained worker finishes its ticket and takes no new one. SPEC §8.2: one that has gone
 * quiet is offline, whatever it said last.
 */
export const workerState = (w: WorkerSummary, now: number): WorkerState => {
  if (w.revokedAt !== null) return "revoked"
  if (w.drainedAt !== null) return w.currentTicket === null ? "drained" : "draining"
  if (w.advertisement === null) return "waiting"
  return now - Date.parse(w.lastSeenAt ?? "") > OFFLINE_AFTER_MS
    ? "offline"
    : w.advertisement.status === "draining"
      ? "draining"
      : w.advertisement.status
}

/**
 * What the owner of a machine should know about its updates, and the command to run on it, if any
 * (SPEC §4.16). This page belongs to the node, so it never names a key and never asks for approval.
 */
export const updateNotice = (
  w: Pick<WorkerSummary, "update" | "revokedAt">,
): { readonly text: string; readonly command: string | null } | null => {
  if (w.update === null || w.revokedAt !== null) return null
  const status = "schwartz-worker update"
  switch (w.update.state) {
    case "current":
      return null
    case "waiting":
      return w.update.mode === "automatic"
        ? {
            text: "Updates after its current job, unless it says that it needs approval:",
            command: status,
          }
        : {
            text: "An update waits for approval. Read it on the machine:",
            command: `${status} show`,
          }
    case "failed":
      return { text: "An update was not installed. On the machine:", command: status }
    case "refused":
      return { text: "It refuses the update this node offers. On the machine:", command: status }
    case "no-key":
      return {
        text: "It has no release key, so it cannot update. On the machine:",
        command: status,
      }
  }
}

/** Sums of tickets per outcome across every worker. */
export const ticketsByOutcome = (rows: ReadonlyArray<UsageSummary>): Array<[string, number]> => {
  const sums = new Map<string, number>()
  for (const r of rows) sums.set(r.outcome, (sums.get(r.outcome) ?? 0) + r.tickets)
  return [...sums]
}

/** How long a token is good (SPEC §4.3). */
const PAIRING_MS = 600_000

/**
 * Whether the page still shows a command: not after its time, nor once a machine asked to join since it
 * was made. That was this command, unless an older one was still good; then a new one is a press away.
 */
export const commandUsable = (
  command: { readonly expiresAt: string },
  machines: ReadonlyArray<{ readonly requestedAt: string }>,
  now: number,
): boolean => {
  const until = Date.parse(command.expiresAt)
  return until > now && !machines.some((m) => Date.parse(m.requestedAt) >= until - PAIRING_MS)
}

/** The models for which a machine gets no job now, as it kept failing (SPEC §4.6). */
export const pausesNow = (
  w: Pick<WorkerSummary, "pauses" | "revokedAt">,
  now: number,
): WorkerSummary["pauses"] =>
  w.revokedAt !== null ? [] : w.pauses.filter((p) => Date.parse(p.until) > now)

/**
 * Whether there is something to resume that this person may: a drain, but for an operator not one of
 * the owner's, or else a pause.
 */
export const canResume = (
  w: Pick<WorkerSummary, "drainedAt" | "drainedBy" | "pauses" | "revokedAt">,
  session: Session,
  now: number,
): boolean =>
  w.drainedAt === null
    ? pausesNow(w, now).length > 0
    : session.role === "owner" || w.drainedBy === session.handle

/** Milliseconds until the nearest waiting machine expires, or null when none waits. */
export const msUntilNextExpiry = (
  rows: ReadonlyArray<{ readonly endedAt: string | null; readonly expiresAt: string }>,
  now: number,
): number | null => {
  const times = rows.filter((r) => r.endedAt === null).map((r) => Date.parse(r.expiresAt) - now)
  return times.length === 0 ? null : Math.max(0, Math.min(...times))
}
