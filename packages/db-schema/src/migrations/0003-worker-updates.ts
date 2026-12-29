import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`ALTER TABLE workers ADD COLUMN update_status jsonb`
  yield* sql`COMMENT ON COLUMN workers.update_status IS
    'What the machine last said about its updates, signed by it (SPEC §6.9). For people to see: nothing depends on it.'`
})
