import { expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { sharedPglite } from "./shared-pglite.ts"

it("doUpdate reads the proposed row on PostgreSQL", async () => {
  const pg = await sharedPglite()
  await pg.exec(
    "CREATE TABLE users (id int PRIMARY KEY, name text); INSERT INTO users VALUES (1, 'old')",
  )
  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({ tables: { users: { id: integer().primaryKey(), name: text() } } }),
  })
  const q = db
    .insertInto("users")
    .values({ id: 1, name: "new" })
    .onConflict(["id"])
    .doUpdate(({ excluded }) => ({ name: excluded.name }))
    .toSQL()
  await pg.query(q.sql, [...q.params])
  expect((await pg.query("SELECT name FROM users")).rows).toEqual([{ name: "new" }])
})
