import { defineSchema, integer, sumak, text } from "sumak"
import { sqliteDialect } from "sumak/sqlite"

const schema = defineSchema({
  tables: { users: { id: integer().primaryKey(), name: text().notNull() } },
})
const db = sumak({ dialect: sqliteDialect(), schema })

const copying = sumak({
  dialect: sqliteDialect(),
  schema,
  driver: {
    connection: "single",
    capabilities: {
      dialect: "sqlite",
      transactions: "interactive",
      savepoints: true,
      isolation: [],
      stream: false,
      cancel: "local",
      namedStatements: false,
      settings: false,
      copy: false,
    },
    query: async () => [],
    execute: async () => ({ affected: 1 }),
  },
})

export default {
  async fetch(request) {
    const id = Number(new URL(request.url).searchParams.get("id"))
    const { sql, params } = db
      .selectFrom("users")
      .select("id", "name")
      .where(({ users }) => users.id.eq(id))
      .toSQL()
    const copied = await copying.copyInto("users", [{ id, name: "Ada" }])
    return Response.json({ sql, params, copied })
  },
}
