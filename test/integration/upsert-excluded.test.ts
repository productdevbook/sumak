import { expect, it } from "vitest"

import { excluded } from "../../src/builder/eb.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, text } from "../../src/schema/column.ts"
import { sumak } from "../../src/sumak.ts"
import { sharedPglite } from "./shared-pglite.ts"

it("excluded() reads the proposed row on PostgreSQL", async () => {
  const pg = await sharedPglite()
  await pg.exec(
    "CREATE TABLE users (id int PRIMARY KEY, name text); INSERT INTO users VALUES (1, 'old')",
  )
  const db = sumak({
    dialect: pgDialect(),
    tables: { users: { id: integer().primaryKey(), name: text() } },
  })
  const q = db
    .insertInto("users")
    .values({ id: 1, name: "new" })
    .onConflict({ columns: ["id"], do: { update: { name: excluded<string>("name") } } })
    .toSQL()
  await pg.query(q.sql, [...q.params])
  expect((await pg.query("SELECT name FROM users")).rows).toEqual([{ name: "new" }])
})
