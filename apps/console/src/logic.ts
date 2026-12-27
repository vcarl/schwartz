/** Pure helpers behind the pages, kept apart so vitest can run them without a browser. */
import type { Session, UsageSummary, WorkerSummary } from "@schwartz/contracts/console"

const reason = (e: { readonly reason?: unknown }) => String(e.reason)

const CONFLICTS: Record<string, string> = {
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

/** SPEC §8.1: a drained worker finishes its ticket and takes no new one. */
export const workerState = (w: WorkerSummary): WorkerState => {
  if (w.revokedAt !== null) return "revoked"
  if (w.drainedAt !== null) return w.currentTicket === null ? "drained" : "draining"
  return w.advertisement === null
    ? "waiting"
    : w.advertisement.status === "draining"
      ? "draining"
      : w.advertisement.status
}

/** Sums of tickets per outcome across every worker. */
export const ticketsByOutcome = (rows: ReadonlyArray<UsageSummary>): Array<[string, number]> => {
  const sums = new Map<string, number>()
  for (const r of rows) sums.set(r.outcome, (sums.get(r.outcome) ?? 0) + r.tickets)
  return [...sums]
}

/** An operator may not resume a worker that someone else, the owner, drained. */
export const canResume = (w: Pick<WorkerSummary, "drainedBy">, session: Session): boolean =>
  session.role === "owner" || w.drainedBy === session.handle
