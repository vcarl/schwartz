import { mkdtempSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type EnrollmentRequest,
  type EnrollmentStatus,
  enrollArguments,
  fingerprintWordsOf,
  generateKeyPair,
  type KeyPair,
  RequestRefused,
  signObject,
  workerIdOf,
} from "@schwartz/contracts"
import { Effect } from "effect"
import { expect, it } from "vitest"
import {
  confirmNode,
  enroll,
  HardwareChanged,
  loadMachine,
  parsePairing,
  readNode,
  retireKey,
  saveNode,
} from "../src/index.ts"
import { makeStub } from "./stub.ts"

const token = "A".repeat(22)
const refuse = (reason: RequestRefused["reason"]) => Effect.fail(new RequestRefused({ reason }))
const pending = (): EnrollmentStatus => ({
  status: "pending",
  // Not this machine's: the worker must not repeat them.
  fingerprintWords: ["zoo", "zoo", "zoo", "zoo", "zoo", "zoo"],
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
})

/** A node that holds one enrollment, whose status the test sets once the request arrived. */
const setUp = (
  options: {
    readonly outcome?: EnrollmentStatus
    readonly signWith?: KeyPair
    readonly loseAnswer?: boolean
  } = {},
) => {
  let request: EnrollmentRequest | undefined
  let asked = 0
  const said: Array<string> = []
  const stub = makeStub({
    onEnroll: (r) => {
      request = r
      return options.loseAnswer ? Effect.die("lost") : Effect.succeed(pending())
    },
    onEnrollment: () => {
      if (request === undefined) return refuse("unknown-key")
      asked += 1
      if (asked < 2) return Effect.succeed(pending())
      if (options.outcome) return Effect.succeed(options.outcome)
      const { signature: _s, signedAt: _t, token: _k, node: _n, kind: _kind, ...machine } = request
      return Effect.succeed({
        status: "enrolled",
        record: signObject(options.signWith ?? stub.coordinator, {
          kind: "enrollment" as const,
          workerId: workerIdOf(request.machineKeyId),
          operatorHandle: "ada",
          ...machine,
          attestation: { tier: "none" as const },
          fingerprintWords: fingerprintWordsOf(request.machineKeyId),
          calibration: null,
          operatorApproval: "ab".repeat(32),
          enrolledAt: new Date().toISOString(),
          coordinatorKeyId: stub.coordinator.keyId,
        }),
      } as EnrollmentStatus)
    },
  })
  const go = () =>
    Effect.runPromise(
      enroll({
        machine: stub.config.machine,
        workerBuild: "cd".repeat(32),
        coordinatorUrl: stub.config.coordinatorUrl,
        coordinatorPublicKey: stub.config.coordinatorPublicKey,
        token,
        pollMs: 5,
        say: (text) => said.push(text),
      }).pipe(Effect.provide(stub.client)),
    )
  return { stub, go, said }
}

it("sends the token once, shows this key's six words and waits for the operator (SPEC §4.3)", async () => {
  const { stub, go, said } = setUp()
  expect(await go()).toEqual({
    outcome: "enrolled",
    workerId: stub.config.machine.workerId,
    operatorHandle: "ada",
    already: false,
  })
  expect(stub.requests.filter((r) => r.kind === "enroll").map((r) => r.body["token"])).toEqual([
    token,
  ])
  expect(said.join("\n")).toContain(fingerprintWordsOf(stub.config.machine.pair.keyId).join("  "))
  expect(said.join("\n")).not.toContain("zoo  zoo")
  // Run again, it finds itself enrolled and does not spend a token.
  expect(await go()).toMatchObject({ outcome: "enrolled", already: true, operatorHandle: "ada" })
  expect(stub.kinds().filter((k) => k === "enroll")).toHaveLength(1)
})

it("asks what became of a request whose answer was lost, and never repeats it", async () => {
  const lost = setUp()
  lost.stub.fail("enroll", 1) // it never arrives
  expect(await lost.go()).toMatchObject({ outcome: "failed", reason: "not-received" })
  expect(lost.stub.kinds()).not.toContain("enroll")

  const answered = setUp({ loseAnswer: true })
  expect(await answered.go()).toMatchObject({ outcome: "enrolled" })
  expect(answered.stub.kinds().filter((k) => k === "enroll")).toHaveLength(1)
})

it.each(["bad-token", "token-reused", "discarded", "expired"] as const)(
  "says what to do when the node answers %s",
  async (reason) => {
    const { go } = setUp({ outcome: { status: "refused", reason } })
    expect(await go()).toMatchObject({
      outcome: "failed",
      reason,
      advice: expect.stringMatching(/run `schwartz-worker join`, press Add machine/),
    })
  },
)

it("does not believe a record signed by another key", async () => {
  const { go } = setUp({ signWith: generateKeyPair() })
  expect(await go()).toMatchObject({ outcome: "failed", reason: "bad-record" })
})

it("leaves the token unused when the node cannot be reached", async () => {
  const { stub, go } = setUp()
  stub.fail("enrollment", 1)
  expect(await go()).toMatchObject({ outcome: "failed", reason: "unreachable" })
  expect(stub.requests).toEqual([])
})

it("reads the console's command and saves the node; the environment wins (SPEC §4.3)", () => {
  const node = {
    coordinatorUrl: "https://node.example",
    coordinatorPublicKey: generateKeyPair().publicKey,
  }
  const pairing = { ...node, token: `-${"A".repeat(21)}`, releaseKey: null }
  const args = enrollArguments(pairing).split(" ")
  expect(parsePairing(args.slice(1))).toEqual(pairing)
  const offering = { ...pairing, releaseKey: generateKeyPair().publicKey }
  const more = enrollArguments(offering).split(" ")
  expect(parsePairing(more.slice(1))).toEqual(offering)
  // The node writes this command, and may not choose the update mode with it (SPEC §4.16).
  expect(parsePairing([...args.slice(1), "--mode=automatic"])).toBeNull()
  expect(parsePairing([...more.slice(1), "--mode=automatic"])).toBeNull()
  expect(parsePairing([...args.slice(1), "--release-key=short"])).toBeNull()
  expect(parsePairing(args.slice(2))).toBeNull()
  expect(parsePairing([...args.slice(1, 3), "--token=short"])).toBeNull()

  const home = mkdtempSync(join(tmpdir(), "worker-node-"))
  expect(readNode(home, {})).toBeNull()
  saveNode(home, node)
  expect(readNode(home, {})).toEqual(node)
  expect(readNode(home, { COORDINATOR_URL: "http://127.0.0.1:1" })).toEqual({
    ...node,
    coordinatorUrl: "http://127.0.0.1:1",
  })
})

it("gives a machine with other hardware a new key and keeps the old one aside (SPEC §4.3)", () => {
  const home = mkdtempSync(join(tmpdir(), "worker-node-"))
  const { publicKey } = generateKeyPair()
  const first = loadMachine(home, publicKey, true, "cpu")
  writeFileSync(join(home, "hardware-id"), "0".repeat(64))
  expect(() => loadMachine(home, publicKey, true, "cpu")).toThrow(HardwareChanged)
  retireKey(home)
  expect(loadMachine(home, publicKey, true, "cpu").workerId).not.toBe(first.workerId)
  expect(readdirSync(home)).toContain(`machine-key.${first.workerId}.old.pem`)
})

it("takes another address only from the node that enrolled this machine (SPEC §4.3)", async () => {
  const confirm = ({ stub }: ReturnType<typeof setUp>) =>
    Effect.runPromise(
      confirmNode(
        stub.config.machine,
        stub.config.coordinatorUrl,
        stub.config.coordinatorPublicKey,
      ).pipe(
        Effect.provide(stub.client),
        Effect.as("the node"),
        Effect.catchDefect((e) => Effect.succeed(String(e))),
      ),
    )
  const real = setUp()
  // It does not know the machine yet.
  expect(await confirm(real)).toContain("Nothing was changed")
  await real.go()
  expect(await confirm(real)).toBe("the node")
  const impostor = setUp({ signWith: generateKeyPair() })
  await impostor.go()
  expect(await confirm(impostor)).toContain("Nothing was changed")
  // The right key, but the record of another machine.
  const { stub } = setUp()
  const other = setUp({ signWith: stub.coordinator })
  await other.go()
  const { machine } = other.stub.config
  const swapped = await Effect.runPromise(
    confirmNode(
      { ...stub.config.machine, pair: generateKeyPair() },
      other.stub.config.coordinatorUrl,
      stub.config.coordinatorPublicKey,
    ).pipe(
      Effect.provide(other.stub.client),
      Effect.as("the node"),
      Effect.catchDefect((e) => Effect.succeed(String(e))),
    ),
  )
  expect(machine.workerId).not.toBe(stub.config.machine.workerId)
  expect(swapped).toContain("Nothing was changed")
})

it("forgets where the storage was when it saves a node, which may be another one", () => {
  const home = mkdtempSync(join(tmpdir(), "enroll-storage-"))
  writeFileSync(join(home, "storage-host"), "https://old.example.org\n")
  const coordinatorPublicKey = generateKeyPair().publicKey
  saveNode(home, { coordinatorUrl: "https://node.example.org", coordinatorPublicKey })
  expect(readdirSync(home)).toEqual(["node.json"])
})
