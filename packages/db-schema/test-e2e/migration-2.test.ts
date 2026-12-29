/** Migration 2 on a node that has worked (SPEC §2, §8.2): history stays, and nothing waits forever. */
import { expect, it } from "@effect/vitest"
import {
  decodeStrict,
  digestOf,
  generateKeyPair,
  UsageRecord,
  verifyLogChain,
  verifyObject,
} from "@schwartz/contracts"
import { ConfigProvider, Effect, Layer, Schema } from "effect"
import { SqlClient } from "effect/sql"
import {
  JobRow,
  LogEntryRow,
  layerDatabase,
  ModelSpecRow,
  migrate,
  ReceiptRow,
  RuntimeBuildRow,
  StoredTicket,
} from "../src/index.ts"
import { makeTestDatabase } from "../src/testing.ts"
import { seedOldNode } from "../src/testing-old-node.ts"

const emptyDatabase = Layer.unwrap(
  Effect.map(makeTestDatabase, (url) =>
    layerDatabase.pipe(
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ DATABASE_URL: url }))),
    ),
  ),
)

it.effect("keeps every record as it was, and ends what can no longer run", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const coordinator = generateKeyPair()
    const old = yield* seedOldNode(coordinator)
    /** What was signed, recorded or counted, as Postgres holds it. */
    const history = Effect.gen(function* () {
      const kept = [
        "SELECT entry::text FROM log_entries ORDER BY index",
        "SELECT receipt::text FROM receipts",
        "SELECT e::text FROM executions e ORDER BY digest",
        "SELECT g::text FROM grades g ORDER BY execution_digest",
        "SELECT digest, spec::text FROM model_specs ORDER BY digest",
        "SELECT digest, ticket::text FROM tickets ORDER BY digest",
        "SELECT enrollment::text, advertisement::text FROM workers ORDER BY id",
        "SELECT i::text FROM job_items i ORDER BY job_id, position",
        "SELECT record::text FROM usage_records WHERE record->>'outcome' <> 'cancelled'",
      ]
      return yield* Effect.forEach(kept, (query) => sql.unsafe(query))
    })
    const before = yield* history
    expect((yield* migrate).map(([id]) => id)).toEqual([2, 3, 4])
    expect(yield* history).toEqual(before)

    const read = <S extends Schema.ConstraintDecoder<unknown>>(row: S, query: string) =>
      Effect.flatMap(sql.unsafe(query), Schema.decodeUnknownEffect(Schema.Array(row)))
    const log = yield* read(LogEntryRow, "SELECT * FROM log_entries ORDER BY index")
    expect(verifyLogChain(log.map((l) => l.entry))).toBe(true)
    const [receipt] = yield* read(ReceiptRow, "SELECT * FROM receipts")
    expect(verifyObject(coordinator.publicKey, receipt?.receipt ?? { signature: "" })).toBe(true)
    const tickets = yield* sql<{ digest: string; ticket: unknown; state: string }>`
      SELECT digest, ticket, state FROM tickets ORDER BY state`
    expect(tickets.map((t) => t.state)).toEqual(["accepted", "cancelled"])
    for (const { digest, ticket } of tickets) {
      const signed = yield* decodeStrict(StoredTicket)(ticket)
      expect(digestOf(signed)).toBe(digest)
      expect(verifyObject(coordinator.publicKey, signed)).toBe(true)
    }

    const specs = yield* read(ModelSpecRow, "SELECT * FROM model_specs")
    expect(specs.map((s) => s.retired)).toEqual([true, true, true])
    const jobs = yield* read(JobRow, "SELECT * FROM jobs")
    expect(Object.fromEntries(jobs.map((j) => [j.requesterReference, j.state]))).toEqual({
      "old-accepted": "accepted",
      "old-leased": "abandoned",
      "old-queued": "abandoned",
      "old-abandoned": "abandoned",
    })
    const [cancelled] = yield* sql<{ record: unknown }>`
      SELECT record FROM usage_records WHERE record->>'outcome' = 'cancelled'`
    expect(yield* decodeStrict(UsageRecord)(cancelled?.record)).toMatchObject({
      ticketId: old.live.ticket.ticketId,
      jobId: old.jobs.leased,
      modelSpecDigest: digestOf(old.specs[1]),
      tokenLimit: 128,
      quantities: [{ executionsRequested: 4, executionsCompleted: null }],
      queuedAt: old.live.ticket.issuedAt,
      acceptedAt: null,
    })

    // The specs said what the first build runs. Nothing says it of the second, and too much of the third.
    const builds = yield* read(RuntimeBuildRow, "SELECT * FROM runtime_builds")
    expect(new Map(builds.map((b) => [b.digest, b.family]))).toEqual(
      new Map([
        [old.build, "fake"],
        [old.unnamedBuild, null],
        [old.disputedBuild, null],
      ]),
    )
    expect(yield* migrate).toEqual([])
  }).pipe(Effect.provide(emptyDatabase), Effect.scoped),
)
