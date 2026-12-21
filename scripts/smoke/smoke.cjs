const assert = require("node:assert/strict")

const core = require("sumak")
const pg = require("sumak/pg")

const db = core.sumak({
  dialect: pg.pgDialect(),
  schema: core.defineSchema({ tables: { users: { id: core.integer().primaryKey() } } }),
})
assert.equal(db.selectFrom("users").select("id").toSQL().sql, 'SELECT "id" FROM "users"')
console.log("require() works")
