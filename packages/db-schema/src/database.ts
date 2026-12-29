import { NodeServices } from "@effect/platform-node"
import { PgClient, PgMigrator } from "@effect/sql-pg"
import { Config, Effect, String as Str } from "effect"
import init from "./migrations/0001-init.ts"
import workerContract from "./migrations/0002-worker-contract.ts"
import workerUpdates from "./migrations/0003-worker-updates.ts"
import pushToken from "./migrations/0004-push-token.ts"

/**
 * Postgres at `DATABASE_URL`. Columns are snake_case in SQL and camelCase in rows; the contents
 * of jsonb columns are never renamed, since their digests depend on the names.
 */
export const layerDatabase = PgClient.layerConfig({
  url: Config.Redacted("DATABASE_URL"),
  transformQueryNames: Config.succeed(Str.camelToSnake),
  transformResultNames: Config.succeed(Str.snakeToCamel),
  transformJson: Config.succeed(false),
})

/** Applies every migration that has not run yet. */
export const migrate = PgMigrator.run({
  loader: PgMigrator.fromRecord({
    "1_init": init,
    "2_worker_contract": workerContract,
    "3_worker_updates": workerUpdates,
    "4_push_token": pushToken,
  }),
}).pipe(Effect.provide(NodeServices.layer))
