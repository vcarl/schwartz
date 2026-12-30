/** Pairing this machine with an operator's account (SPEC §4.3). */
import {
  type EnrollmentRecord,
  type EnrollmentStatus,
  fingerprintWordsOf,
  SchwartzApi,
  verifyObject,
} from "@schwartz/contracts"
import { Effect } from "effect"
import { HttpApiClient } from "effect/http-api"
import { isOldNode, maxBodySize, oldNodeAdvice } from "./coordinator.ts"
import { enrollmentRequest, type Machine, signRequest } from "./machine.ts"
import type { NodeAddress } from "./settings.ts"

const REQUEST_MS = 15_000
/** How far the two clocks may differ before we stop waiting for the node to say `expired`. */
const EXPIRY_GRACE_MS = 90_000

export interface Pairing extends NodeAddress {
  readonly machine: Machine
  readonly workerBuild: string
  readonly token: string
  readonly pollMs: number
  /** Tells the person at the terminal something. */
  readonly say: (text: string) => void
}

export type EnrollOutcome =
  | {
      readonly outcome: "enrolled"
      readonly workerId: string
      readonly operatorHandle: string
      /** It was enrolled before this command, which was not used. */
      readonly already: boolean
    }
  /** `advice` says what to do next, in full sentences. */
  | { readonly outcome: "failed"; readonly reason: string; readonly advice: string }

const AGAIN =
  "To try again, run `schwartz-worker join`, press Add machine in the console, and paste the new command."

const ADVICE = {
  "bad-token": `The node does not accept this token: it is unknown, was used before, or is older than 10 minutes. ${AGAIN}`,
  "token-reused": `Someone sent a second request with this token, so the node cancelled it. If that was not you, the command was seen by someone else: keep the next one private. ${AGAIN}`,
  discarded: `The machine was discarded in the console. If the words differed, another machine answered with your token, and discarding it was right. ${AGAIN}`,
  expired: `Nobody confirmed the words within 10 minutes. ${AGAIN}`,
  "clock-skew":
    "This machine's clock is more than a minute off. Turn on time synchronization (Linux: `timedatectl set-ntp true`), then use the same command again.",
  "revoked-key": `This machine's key was revoked. ${AGAIN}`,
  "wrong-node": `The command belongs to another node. ${AGAIN}`,
  "bad-signature": `The node could not verify this machine's request. Update the worker. ${AGAIN}`,
} as const

const failed = (reason: string, advice: string): EnrollOutcome => ({
  outcome: "failed",
  reason,
  advice,
})
const refused = (reason: string): EnrollOutcome =>
  failed(
    reason,
    reason in ADVICE
      ? ADVICE[reason as keyof typeof ADVICE]
      : `The node refused this machine (${reason}). ${AGAIN}`,
  )

export const enroll = Effect.fn("enroll")(function* (pairing: Pairing) {
  const { machine, say } = pairing
  const { worker } = yield* HttpApiClient.make(SchwartzApi, { baseUrl: pairing.coordinatorUrl })
  const status = Effect.suspend(() =>
    worker.enrollment({ payload: signRequest(machine, "enrollment", {}) }),
  ).pipe(maxBodySize, Effect.timeout(REQUEST_MS))

  const checked = (record: EnrollmentRecord, already = false): EnrollOutcome =>
    verifyObject(pairing.coordinatorPublicKey, record) && record.machineKeyId === machine.pair.keyId
      ? {
          outcome: "enrolled",
          workerId: record.workerId,
          operatorHandle: record.operatorHandle,
          already,
        }
      : failed(
          "bad-record",
          `The enrollment is not signed with the key in the command, so this may not be the real node. ${AGAIN}`,
        )

  const wait = Effect.fnUntraced(function* (expiresAt: string) {
    // From our own key, never from the answer: comparing them is what catches an impostor.
    const words = fingerprintWordsOf(machine.pair.keyId)
    say(
      [
        "",
        "This machine's six words:",
        "",
        `    ${words.join("  ")}`,
        "",
        "Compare them with the words the console shows for this machine.",
        "  Same words, same order: confirm there with your passkey.",
        "  Anything else: discard it there. It is not this machine.",
        "",
        "Waiting for the console...",
      ].join("\n"),
    )
    while (true) {
      yield* Effect.sleep(pairing.pollMs)
      const now = yield* Effect.result(status)
      if (now._tag === "Success") {
        if (now.success.status === "enrolled") return checked(now.success.record)
        if (now.success.status === "refused") return refused(now.success.reason)
      } else if (now.failure._tag === "RequestRefused") return refused(now.failure.reason)
      if (Date.now() > Date.parse(expiresAt) + EXPIRY_GRACE_MS) return refused("expired")
    }
  })
  const follow = (s: EnrollmentStatus, already = false) =>
    s.status === "pending"
      ? wait(s.expiresAt)
      : Effect.succeed(s.status === "enrolled" ? checked(s.record, already) : refused(s.reason))

  // This key may already be waiting or enrolled, if the command was stopped and run again. A
  // second request with the token would void it.
  const before = yield* Effect.result(status)
  if (before._tag === "Success" && before.success.status !== "refused")
    return yield* follow(before.success, true)
  if (before._tag === "Failure") {
    const e = before.failure
    if (isOldNode(e)) return failed("old-node", oldNodeAdvice(pairing.coordinatorUrl))
    if (e._tag !== "RequestRefused")
      return failed(
        "unreachable",
        `The node at ${new URL(pairing.coordinatorUrl).host} does not answer. Check this machine's network, then use the same command again: the token has not been used.`,
      )
    if (e.reason !== "unknown-key") return refused(e.reason)
  }

  const sent = yield* Effect.suspend(() =>
    worker.enroll({ payload: enrollmentRequest(machine, pairing.workerBuild, pairing.token) }),
  ).pipe(maxBodySize, Effect.timeout(REQUEST_MS), Effect.result)
  if (sent._tag === "Success") return yield* follow(sent.success)
  if (sent.failure._tag === "RequestRefused") return refused(sent.failure.reason)
  if (sent.failure._tag === "RateLimited")
    return failed(
      "rate-limited",
      "Too many machines tried to join from this network. Wait a minute, then use the same command again.",
    )
  // The answer was lost. Never send the token twice: ask what became of it.
  for (let tries = 0; tries < 5; tries++) {
    yield* Effect.sleep(pairing.pollMs)
    const after = yield* Effect.result(status)
    if (after._tag === "Success") return yield* follow(after.success)
    if (after.failure._tag === "RequestRefused")
      return after.failure.reason === "unknown-key"
        ? failed(
            "not-received",
            "The request did not reach the node, so the token has not been used. Use the same command again.",
          )
        : refused(after.failure.reason)
  }
  return failed(
    "unreachable",
    "The node stopped answering. Use the same command again: it picks up where this one stopped.",
  )
})

/**
 * Throws, in a sentence, unless the node at this address is the one that enrolled this machine: it
 * has to show the machine's enrollment record, signed with the key that was pinned then (SPEC §4.3).
 */
export const confirmNode = Effect.fnUntraced(function* (
  machine: Machine,
  coordinatorUrl: string,
  coordinatorPublicKey: string,
) {
  const { worker } = yield* HttpApiClient.make(SchwartzApi, { baseUrl: coordinatorUrl })
  const answer = yield* worker
    .enrollment({ payload: signRequest(machine, "enrollment", {}) })
    .pipe(maxBodySize, Effect.timeout(REQUEST_MS), Effect.result)
  const enrolled = answer._tag === "Success" && answer.success.status === "enrolled"
  if (
    !enrolled ||
    answer.success.record.machineKeyId !== machine.pair.keyId ||
    !verifyObject(coordinatorPublicKey, answer.success.record)
  )
    throw new Error(
      `${new URL(coordinatorUrl).host} does not answer as the node that this machine joined, or not at all. Compare the address with the node's owner, by phone or message. Nothing was changed.`,
    )
})
