/** For `test-e2e/` suites: a fresh, migrated database on the compose stack. */
import { randomUUID } from "node:crypto"
import { ConfigProvider, Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { layerDatabase, migrate } from "./database.ts"

const urlOf = (database: string) =>
  `postgres://schwartz:schwartz@127.0.0.1:${process.env["SCHWARTZ_PG_PORT"] ?? "55432"}/${database}`

const connect = (url: string) =>
  layerDatabase.pipe(
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ DATABASE_URL: url }))),
  )

/** Creates an empty database, dropped when the scope closes, and returns its `DATABASE_URL`. */
export const makeTestDatabase = Effect.gen(function* () {
  const name = `test_${randomUUID().replaceAll("-", "")}`
  const admin = (statement: string) =>
    SqlClient.SqlClient.pipe(
      Effect.flatMap((sql) => sql.unsafe(statement)),
      Effect.provide(connect(urlOf("schwartz"))),
    )
  yield* Effect.acquireRelease(admin(`CREATE DATABASE ${name}`), () =>
    Effect.orDie(admin(`DROP DATABASE ${name} WITH (FORCE)`)),
  )
  return urlOf(name)
})

/** A client for a fresh database with every migration applied. */
export const layerTestDatabase = Layer.unwrap(
  Effect.map(makeTestDatabase, (url) =>
    Layer.effectDiscard(migrate).pipe(Layer.provideMerge(connect(url))),
  ),
)
