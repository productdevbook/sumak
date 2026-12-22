import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

import activeUsers from "./active-users.sql"
import { schema } from "./schema.mjs"

/** Runs the SQL file on a driver that answers one row, and returns what was sent and read. */
export async function answer() {
  const sent = []
  const driver = {
    connection: "single",
    capabilities: {
      dialect: "pg",
      transactions: "none",
      savepoints: false,
      isolation: [],
      stream: false,
      cancel: "none",
      namedStatements: false,
      settings: false,
      copy: false,
    },
    query: async (sql, params) => {
      sent.push({ sql, params })
      return [{ id: 8, name: "Ada", total: "1" }]
    },
    execute: async () => ({ affected: 0 }),
  }
  const db = sumak({ dialect: pgDialect(), schema, driver })
  const [row] = await activeUsers(db, { active: true, after: 7 }).many()
  return { sent, name: row.name, total: `${typeof row.total} ${row.total}` }
}
