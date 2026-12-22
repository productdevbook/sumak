import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import { InvalidSchemaError } from "../../src/errors.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import type { DiffOptions } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { serializeSchema, stableJson } from "../../src/migrate/snapshot.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { AnySchema } from "../../src/schema/define-schema.ts"
import { schemaInfo } from "../../src/sql/schema-info.ts"
import { sumak } from "../../src/sumak.ts"

interface Texts {
  mysql?: string
  mariadb?: string
  sqlite?: string
  mssql?: string
}

const all: Texts = { mysql: "SET @a = 1", sqlite: "SELECT 1", mssql: "SELECT 1" }

const schemaWith = (texts: Texts | undefined, checked = false, title = "title"): AnySchema => {
  const n = checked ? integer().check(sql`n > 0`) : integer()
  const tables = { posts: { id: integer().primaryKey(), n, [title]: text() } }
  const schema = defineSchema({ tables })
  if (texts === undefined) return schema.triggers(() => [])
  const body = Object.fromEntries(Object.entries(texts).map(([k, v]) => [k, sql`${sql.unsafe(v)}`]))
  return schema.triggers(({ createTrigger }) => [
    createTrigger("t")
      .on("posts")
      .after("INSERT")
      .executeFunction({ name: "f" })
      .body(body)
      .build(),
  ])
}

const plan = (
  before: AnySchema | ReturnType<typeof serializeSchema>,
  after: AnySchema,
  dialect: Dialect,
  options: DiffOptions = {},
): string[] =>
  planMigration(sumak({ dialect, schema: after }), before, after, options).steps.map((s) => s.sql)

const dialects = [mysqlDialect(), sqliteDialect(), mssqlDialect()]

describe("defineSchema", () => {
  it("takes a trigger with a body and no function, and refuses one with neither", () => {
    const tables = { posts: { id: integer().primaryKey() } }
    const make = (withBody: boolean) =>
      defineSchema({ tables }).triggers(({ createTrigger }) => {
        const t = createTrigger("t").on("posts").after("DELETE")
        return [withBody ? t.body({ sqlite: sql`SELECT 1` }).build() : t.build()]
      })
    expect(make(true).objects.triggers[0]!.functionName).toBe("")
    expect(() => make(false)).toThrow(InvalidSchemaError)
  })
})

describe("diffSchemas with trigger bodies", () => {
  it("creates, replaces and drops a trigger", () => {
    const sqlite = sqliteDialect()
    const create = (body: string) =>
      `CREATE TRIGGER "t" AFTER INSERT ON "posts" FOR EACH ROW\nBEGIN\n${body};\nEND`
    expect(plan(schemaWith(undefined), schemaWith(all), sqlite)).toEqual([create("SELECT 1")])
    expect(plan(schemaWith(all), schemaWith({ sqlite: "SELECT 2" }), sqlite)).toEqual([
      'DROP TRIGGER IF EXISTS "t"',
      create("SELECT 2"),
    ])
    expect(plan(schemaWith(all), schemaWith(undefined), sqlite)).toEqual([
      'DROP TRIGGER IF EXISTS "t"',
    ])
  })

  it("compares only the body of its own dialect", () => {
    const changed: Record<string, Texts> = {
      mysql: { ...all, sqlite: "SELECT 9", mssql: "SELECT 9" },
      sqlite: { ...all, mysql: "SET @a = 9", mssql: "SELECT 9" },
      mssql: { ...all, mysql: "SET @a = 9", sqlite: "SELECT 9" },
    }
    for (const dialect of dialects) {
      const after = schemaWith(changed[dialect.name]!)
      expect(plan(schemaWith(all), after, dialect), dialect.name).toEqual([])
      const stored = JSON.parse(stableJson(serializeSchema(schemaWith(all), dialect)))
      expect(plan(stored, after, dialect), dialect.name).toEqual([])
    }
    expect(plan(schemaWith(all), schemaWith({}), pgDialect())).toEqual([])
  })

  it("compares the body MariaDB runs", () => {
    const mariadb = mysqlDialect({ flavor: "mariadb" })
    const own = { mysql: "SET @a = 9", mariadb: "SET @a = 1" }
    expect(plan(schemaWith(all), schemaWith(own), mariadb)).toEqual([])
    expect(plan(schemaWith(all), schemaWith(own), mysqlDialect())).toHaveLength(2)
  })

  it("keeps the body of the dialect in a snapshot, as text", () => {
    const stored = serializeSchema(schemaWith(all), mssqlDialect())
    expect(stored.triggers).toEqual([
      {
        body: { mssql: ["SELECT 1"] },
        events: ["INSERT"],
        forEach: "STATEMENT",
        functionName: "",
        name: "t",
        table: "posts",
        timing: "AFTER",
      },
    ])
    expect(plan(stored, schemaWith({ mssql: "SELECT 2" }), mssqlDialect())).toHaveLength(2)
    expect(serializeSchema(schemaWith(all), pgDialect()).triggers[0]).not.toHaveProperty("body")
  })

  it("writes a column under its database name in a body", () => {
    const schema = defineSchema({
      casing: "snake_case",
      tables: { posts: { id: integer().primaryKey(), userId: integer() } },
    }).triggers(({ createTrigger }) => [
      createTrigger("t")
        .on("posts")
        .after("UPDATE", "userId")
        .body({ sqlite: sql`DELETE FROM a WHERE ${sql.ref("userId")} = 1` })
        .build(),
    ])
    const nodes = diffSchemas(
      defineSchema({ tables: schema.tables, casing: "snake_case" }),
      schema,
      {
        dialect: "sqlite",
      },
    )
    const [step] = plan(
      defineSchema({ tables: schema.tables, casing: "snake_case" }),
      schema,
      sqliteDialect(),
    )
    expect(nodes).toHaveLength(1)
    expect(step).toContain('UPDATE OF "user_id"')
    expect(step).toContain('WHERE "user_id" = 1;')
  })
})

describe("a SQLite rebuild planned without the live database", () => {
  const isTrigger = (statement: string): boolean => /TRIGGER/.test(statement)

  it("creates an unchanged trigger again, once", () => {
    const steps = plan(schemaWith(all), schemaWith(all, true), sqliteDialect())
    expect(steps.some((s) => s.startsWith('DROP TABLE "posts"'))).toBe(true)
    expect(steps.filter(isTrigger)).toHaveLength(1)
    expect(steps.findIndex(isTrigger)).toBeGreaterThan(
      steps.findIndex((s) => s.includes("RENAME TO")),
    )
  })

  it("drops a changed trigger first and creates the new one once", () => {
    const steps = plan(
      schemaWith(all),
      schemaWith({ sqlite: "SELECT 2" }, true),
      sqliteDialect(),
    ).filter(isTrigger)
    expect(steps[0]).toBe('DROP TRIGGER IF EXISTS "t"')
    expect(steps).toHaveLength(2)
    expect(steps[1]).toContain("SELECT 2")
  })

  it("keeps a removed trigger when removals are ignored", () => {
    const steps = plan(schemaWith(all), schemaWith(undefined, true), sqliteDialect(), {
      allowDestructive: "ignore",
    }).filter(isTrigger)
    expect(steps).toHaveLength(1)
    expect(steps[0]).toMatch(/^CREATE TRIGGER/)
  })
})

describe("the database SQL files are described in", () => {
  it("has the triggers on PostgreSQL only", () => {
    for (const dialect of dialects) {
      expect(schemaInfo(schemaWith(all), dialect).ddl.join()).not.toContain("TRIGGER")
    }
  })
})
