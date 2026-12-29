import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE push_tokens (token_sha digest PRIMARY KEY, created_at timestamptz NOT NULL)`
  yield* sql`COMMENT ON TABLE push_tokens IS
    'What lets the owner push to the node''s repository (SPEC §5.9). At most one row.'`
})
