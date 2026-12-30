import { describe, expect, it } from "vitest"
import {
  ago,
  canResume,
  commandUsable,
  describeError,
  inviteFromHash,
  isUnauthorized,
  msUntilNextExpiry,
  pausesNow,
  remaining,
  ticketsByOutcome,
  updateNotice,
  workerState,
} from "./logic.ts"

const now = Date.parse("2026-12-27T12:00:00.000Z")

describe("logic", () => {
  it("names each console error in words, and a cancelled passkey prompt", () => {
    expect(describeError({ _tag: "Conflict", reason: "handle-taken" })).toMatch(/taken/)
    expect(describeError({ _tag: "InviteRefused" })).toMatch(/invite/)
    expect(describeError({ name: "NotAllowedError" })).toMatch(/cancelled/)
    expect(describeError(new Error("x"))).toMatch(/wrong/)
    expect(isUnauthorized({ _tag: "Unauthorized" })).toBe(true)
  })
  it("reads the invite only from a sign-up hash", () => {
    expect(inviteFromHash("#/sign-up/abc_-1")).toBe("abc_-1")
    expect(inviteFromHash("#/machines")).toBeNull()
    expect(inviteFromHash("#/sign-up/a b")).toBeNull()
  })
  it("says how long a token has left and when a worker was seen", () => {
    expect(remaining("2026-12-27T12:09:00.000Z", now)).toBe("in 9 min")
    expect(remaining("2026-12-27T12:00:30.000Z", now)).toBe("in 30 s")
    expect(remaining("2026-12-27T11:59:00.000Z", now)).toBe("expired")
    expect(ago(null, now)).toBe("never")
    expect(ago("2026-12-27T11:55:00.000Z", now)).toBe("5 min ago")
  })
  it("a drained worker with a ticket is draining; a revoked one is revoked", () => {
    const w = { revokedAt: null, drainedAt: "t", currentTicket: {}, advertisement: null } as never
    expect(workerState(w, now)).toBe("draining")
    expect(workerState({ ...(w as object), revokedAt: "t" } as never, now)).toBe("revoked")
    const fresh = { revokedAt: null, drainedAt: null, currentTicket: null, advertisement: null }
    expect(workerState(fresh as never, now)).toBe("waiting")
  })
  it("a worker that has gone quiet is offline, whatever it said last (SPEC §8.2)", () => {
    const seen = (lastSeenAt: string) =>
      workerState(
        {
          revokedAt: null,
          drainedAt: null,
          currentTicket: null,
          advertisement: { status: "online" },
          lastSeenAt,
        } as never,
        now,
      )
    expect(seen("2026-12-27T11:58:30.000Z")).toBe("online")
    expect(seen("2026-12-27T11:58:29.000Z")).toBe("offline")
  })
  it("says what a machine's update needs, and nothing about a revoked one (SPEC §4.16)", () => {
    const w = (state: string, mode = "approve", revokedAt: string | null = null) =>
      updateNotice({ update: { commit: null, mode, state, signedAt: "t" }, revokedAt } as never)
    expect(w("current")).toBeNull()
    expect(updateNotice({ update: null, revokedAt: null })).toBeNull()
    expect(w("waiting")?.command).toBe("schwartz-worker update show")
    expect(w("waiting", "automatic")?.command).toBe("schwartz-worker update")
    expect(w("no-key")?.text).toContain("release key")
    expect(w("failed", "approve", "t")).toBeNull()
  })
  it("an operator cannot resume what the owner drained", () => {
    const op = { handle: "ada", role: "operator" } as const
    const by = (drainedBy: string) => ({
      ...{ drainedAt: "2026-12-27T11:00:00.000Z", drainedBy, revokedAt: null, pauses: [] },
    })
    expect(canResume(by("owner"), op, now)).toBe(false)
    expect(canResume(by("ada"), op, now)).toBe(true)
    expect(canResume(by("ada"), { handle: "owner", role: "owner" }, now)).toBe(true)
    expect(describeError({ _tag: "Forbidden", reason: "owner-only" })).toMatch(/owner/)
  })
  it("offers Resume to a machine that is paused for a model, until the pause ends", () => {
    const op = { handle: "ada", role: "operator" } as const
    const pause = (name: string, until: string) => ({
      model: { digest: "0".repeat(64), name },
      failures: 3,
      until,
    })
    const paused = {
      drainedAt: null,
      drainedBy: null,
      revokedAt: null,
      pauses: [pause("one", "2026-12-27T12:10:00.000Z"), pause("two", "2026-12-27T11:59:00.000Z")],
    }
    // No event marks the end of one, so what the page loaded before may be over.
    expect(pausesNow(paused, now).map((p) => p.model.name)).toEqual(["one"])
    expect(canResume(paused, op, now)).toBe(true)
    expect(canResume(paused, op, now + 600_000)).toBe(false)
    // A drain by the owner stays theirs to end.
    const drained = { ...paused, drainedAt: "2026-12-27T11:00:00.000Z", drainedBy: "owner" }
    expect(canResume(drained, op, now)).toBe(false)
    expect(pausesNow({ ...paused, revokedAt: "2026-12-27T11:00:00.000Z" }, now)).toEqual([])
  })
  it("an ended machine says what happened, and a reused token warns", () => {
    expect(describeError({ _tag: "Conflict", reason: "expired" })).toMatch(/in time/)
    expect(describeError({ _tag: "Conflict", reason: "discarded" })).toMatch(/discarded/)
    expect(describeError({ _tag: "Conflict", reason: "token-reused" })).toMatch(/someone else/)
  })
  it("asks again when the nearest waiting machine expires", () => {
    const row = (endedAt: string | null, expiresAt: string) => ({ endedAt, expiresAt })
    expect(
      msUntilNextExpiry(
        [
          row(null, "2026-12-27T12:05:00.000Z"),
          row(null, "2026-12-27T12:02:00.000Z"),
          row("2026-12-27T11:00:00.000Z", "2026-12-27T11:01:00.000Z"),
        ],
        now,
      ),
    ).toBe(120_000)
    expect(msUntilNextExpiry([row(null, "2026-12-27T11:00:00.000Z")], now)).toBe(0)
    expect(
      msUntilNextExpiry([row("2026-12-27T11:00:00.000Z", "2026-12-27T11:01:00.000Z")], now),
    ).toBeNull()
  })
  it("shows a command until a machine used it or its time is over", () => {
    const command = { expiresAt: "2026-12-27T12:10:00.000Z" }
    const earlier = { requestedAt: "2026-12-27T11:59:00.000Z" }
    const since = { requestedAt: "2026-12-27T12:00:30.000Z" }
    expect(commandUsable(command, [earlier], now + 60_000)).toBe(true)
    expect(commandUsable(command, [earlier, since], now + 60_000)).toBe(false)
    expect(commandUsable(command, [], now + 600_000)).toBe(false)
  })
  it("sums tickets per outcome", () => {
    const row = (outcome: string, tickets: number) => ({ outcome, tickets }) as never
    expect(ticketsByOutcome([row("accepted", 2), row("rejected", 1), row("accepted", 3)])).toEqual([
      ["accepted", 5],
      ["rejected", 1],
    ])
  })
})
