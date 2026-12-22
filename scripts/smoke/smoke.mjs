import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const manifest = JSON.parse(
  readFileSync(new URL("./node_modules/sumak/package.json", import.meta.url), "utf8"),
)
const entries = Object.keys(manifest.exports)
for (const key of entries) {
  // A preload: it exports nothing, and changes how every later module loads.
  if (key === "./sql/register") continue
  const specifier = key === "." ? "sumak" : `sumak/${key.slice(2)}`
  const entry = await import(specifier)
  assert.ok(Object.keys(entry).length > 0, `${specifier} exports nothing`)
}

const { defineSchema, integer, sumak, text } = await import("sumak")
const { mssqlDialect } = await import("sumak/mssql")
const { mysqlDialect } = await import("sumak/mysql")
const { pgDialect } = await import("sumak/pg")
const { sqliteDialect } = await import("sumak/sqlite")

const schema = defineSchema({
  tables: { users: { id: integer().primaryKey(), name: text().notNull() } },
})
const expected = [
  [pgDialect(), 'SELECT "id", "name" FROM "users" WHERE ("id" = $1)'],
  [mysqlDialect(), "SELECT `id`, `name` FROM `users` WHERE (`id` = ?)"],
  [sqliteDialect(), 'SELECT "id", "name" FROM "users" WHERE ("id" = ?)'],
  [mssqlDialect(), "SELECT [id], [name] FROM [users] WHERE ([id] = @p0)"],
]
for (const [dialect, sql] of expected) {
  const query = sumak({ dialect, schema })
    .selectFrom("users")
    .select("id", "name")
    .where(({ users }) => users.id.eq(7))
    .toSQL()
  assert.equal(query.sql, sql)
  assert.deepEqual(query.params, [7])
}

const sent = []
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
    execute: async (sql) => {
      sent.push(sql)
      return { affected: 1 }
    },
  },
})
assert.deepEqual(await copying.copyInto("users", [{ id: 1, name: "Ada" }]), {
  rows: 1,
  method: "insert",
})
assert.deepEqual(sent, ['INSERT INTO "users" ("id", "name") VALUES (?, ?)'])

console.log(`sumak ${manifest.version}: ${entries.length} entries, ${expected.length} dialects`)
