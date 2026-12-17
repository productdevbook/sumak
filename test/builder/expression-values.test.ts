import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull(), age: integer() },
    staging: { id: integer(), name: text().notNull(), age: integer() },
  },
})

describe("Expression values in onConflict DO UPDATE", () => {
  it("pg prints them as expressions, not parameters", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .insertInto("users")
      .values({ name: "a" })
      .onConflict(["id"])
      .doUpdate(({ users, excluded }) => ({ name: excluded.name, age: users.age.add(1) }))
      .toSQL()
    expect(q.sql).toBe(
      'INSERT INTO "users" ("name") VALUES ($1) ON CONFLICT ("id") DO UPDATE SET "name" = "excluded"."name", "age" = ("users"."age" + $2)',
    )
    expect(q.params).toEqual(["a", 1])
  })

  it("sqlite prints them as expressions, not parameters", () => {
    const db = sumak({ dialect: sqliteDialect(), schema })
    const q = db
      .insertInto("users")
      .values({ name: "a" })
      .onConflict(["id"])
      .doUpdate(({ users, excluded }) => ({ name: excluded.name, age: users.age.add(1) }))
      .toSQL()
    expect(q.sql).toBe(
      'INSERT INTO "users" ("name") VALUES (?) ON CONFLICT ("id") DO UPDATE SET "name" = "excluded"."name", "age" = ("users"."age" + ?)',
    )
    expect(q.params).toEqual(["a", 1])
  })

  it("plain values stay parameters next to expressions", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .insertInto("users")
      .values({ name: "a" })
      .onConflict(["id"])
      .doUpdate(({ users }) => ({ name: "b", age: users.age.add(1) }))
      .toSQL()
    expect(q.sql).toBe(
      'INSERT INTO "users" ("name") VALUES ($1) ON CONFLICT ("id") DO UPDATE SET "name" = $2, "age" = ("users"."age" + $3)',
    )
    expect(q.params).toEqual(["a", "b", 1])
  })
})

describe("Expression values in MERGE", () => {
  it("pg prints WHEN MATCHED UPDATE and WHEN NOT MATCHED INSERT values as expressions", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .mergeInto("users")
      .using("staging", "s", ({ users, s }) => users.id.eq(s.id))
      .whenMatched()
      .update(({ s }) => ({ name: s.name, age: 3 }))
      .whenNotMatched()
      .insert(({ s }) => ({ name: s.name, age: 4 }))
      .toSQL()
    expect(q.sql).toBe(
      'MERGE INTO "users" USING "staging" AS "s" ON ("users"."id" = "s"."id") WHEN MATCHED THEN UPDATE SET "name" = "s"."name", "age" = $1 WHEN NOT MATCHED THEN INSERT ("name", "age") VALUES ("s"."name", $2)',
    )
    expect(q.params).toEqual([3, 4])
  })

  it("NOT MATCHED BY SOURCE UPDATE accepts expressions", () => {
    const db = sumak({ dialect: pgDialect(), schema })
    const q = db
      .mergeInto("users")
      .using("staging", "s", ({ users, s }) => users.id.eq(s.id))
      .whenNotMatchedBySource()
      .update(({ users }) => ({ age: users.age.mul(0) }))
      .toSQL()
    expect(q.sql).toBe(
      'MERGE INTO "users" USING "staging" AS "s" ON ("users"."id" = "s"."id") WHEN NOT MATCHED BY SOURCE THEN UPDATE SET "age" = ("users"."age" * $1)',
    )
    expect(q.params).toEqual([0])
  })

  it("mssql prints them as expressions too", () => {
    const db = sumak({ dialect: mssqlDialect(), schema })
    const q = db
      .mergeInto("users")
      .using("staging", "s", ({ users, s }) => users.id.eq(s.id))
      .whenMatched()
      .update(({ s }) => ({ name: s.name }))
      .toSQL()
    expect(q.sql).toContain("UPDATE SET [name] = [s].[name]")
    expect(q.params).toEqual([])
  })
})
