import { defineSchema, integer, sumak, text } from "sumak"
import { sqliteDialect } from "sumak/sqlite"

const db = sumak({
  dialect: sqliteDialect(),
  schema: defineSchema({
    tables: { users: { id: integer().primaryKey(), name: text().notNull() } },
  }),
})

export default {
  fetch(request) {
    const id = Number(new URL(request.url).searchParams.get("id"))
    const { sql, params } = db
      .selectFrom("users")
      .select("id", "name")
      .where(({ users }) => users.id.eq(id))
      .toSQL()
    return Response.json({ sql, params })
  },
}
