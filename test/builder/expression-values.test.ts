import { describe, expect, it } from "vitest"

import { typedAdd, typedCol, typedLit } from "../../src/ast/typed-expression.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { sumak } from "../../src/sumak.ts"

const tables = {
  users: { id: serial().primaryKey(), name: text().notNull(), age: integer().nullable() },
  staging: { id: integer(), name: text().notNull(), age: integer().nullable() },
}

describe("Expression values in onConflict DO UPDATE", () => {
  const values = {
    name: typedCol<string>("name", "excluded"),
    age: typedAdd(typedCol<number>("age", "users"), typedLit(1)),
  }

  it("pg prints them as expressions, not parameters", () => {
    const db = sumak({ dialect: pgDialect(), tables })
    const q = db
      .insertInto("users")
      .values({ name: "a" })
      .onConflict({ columns: ["id"], do: { update: values } })
      .toSQL()
    expect(q.sql).toBe(
      'INSERT INTO "users" ("name") VALUES ($1) ON CONFLICT ("id") DO UPDATE SET "name" = "excluded"."name", "age" = ("users"."age" + 1)',
    )
    expect(q.params).toEqual(["a"])
  })

  it("sqlite prints them as expressions, not parameters", () => {
    const db = sumak({ dialect: sqliteDialect(), tables })
    const q = db
      .insertInto("users")
      .values({ name: "a" })
      .onConflict({ columns: ["id"], do: { update: values } })
      .toSQL()
    expect(q.sql).toBe(
      'INSERT INTO "users" ("name") VALUES (?) ON CONFLICT ("id") DO UPDATE SET "name" = "excluded"."name", "age" = ("users"."age" + 1)',
    )
    expect(q.params).toEqual(["a"])
  })

  it("plain values stay parameters next to expressions", () => {
    const db = sumak({ dialect: pgDialect(), tables })
    const q = db
      .insertInto("users")
      .values({ name: "a" })
      .onConflict({
        columns: ["id"],
        do: { update: { name: "b", age: typedAdd(typedCol<number>("age"), typedLit(1)) } },
      })
      .toSQL()
    expect(q.sql).toBe(
      'INSERT INTO "users" ("name") VALUES ($1) ON CONFLICT ("id") DO UPDATE SET "name" = $2, "age" = ("age" + 1)',
    )
    expect(q.params).toEqual(["a", "b"])
  })
})

describe("Expression values in MERGE", () => {
  it("pg prints WHEN MATCHED UPDATE and WHEN NOT MATCHED INSERT values as expressions", () => {
    const db = sumak({ dialect: pgDialect(), tables })
    const q = db
      .mergeInto("users", {
        source: "staging",
        alias: "s",
        on: ({ target, source }) => target.id.eq(source.id),
      })
      .whenMatchedThenUpdate({ name: typedCol<string>("name", "s"), age: typedLit(3) })
      .whenNotMatchedThenInsert({ name: typedCol<string>("name", "s"), age: 4 })
      .toSQL()
    expect(q.sql).toBe(
      'MERGE INTO "users" USING "staging" AS "s" ON ("users"."id" = "s"."id") WHEN MATCHED THEN UPDATE SET "name" = "s"."name", "age" = 3 WHEN NOT MATCHED THEN INSERT ("name", "age") VALUES ("s"."name", $1)',
    )
    expect(q.params).toEqual([4])
  })

  it("NOT MATCHED BY SOURCE UPDATE accepts expressions", () => {
    const db = sumak({ dialect: pgDialect(), tables })
    const q = db
      .mergeInto("users", {
        source: "staging",
        alias: "s",
        on: ({ target, source }) => target.id.eq(source.id),
      })
      .whenNotMatchedBySourceThenUpdate({ age: typedLit(0) })
      .toSQL()
    expect(q.sql).toBe(
      'MERGE INTO "users" USING "staging" AS "s" ON ("users"."id" = "s"."id") WHEN NOT MATCHED BY SOURCE THEN UPDATE SET "age" = 0',
    )
  })

  it("mssql prints them as expressions too", () => {
    const db = sumak({ dialect: mssqlDialect(), tables })
    const q = db
      .mergeInto("users", {
        source: "staging",
        alias: "s",
        on: ({ target, source }) => target.id.eq(source.id),
      })
      .whenMatchedThenUpdate({ name: typedCol<string>("name", "s") })
      .toSQL()
    expect(q.sql).toContain("UPDATE SET [name] = [s].[name]")
    expect(q.params).toEqual([])
  })
})
