import { describe, expect, expectTypeOf, it } from "vitest"

import { compileDDL, ddl } from "../../src/ddl.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidSchemaError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { schemaOfSnapshot, serializeSchema, stableJson } from "../../src/migrate/snapshot.ts"
import { integer, text, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({ tables: {} })
const pg = sumak({ dialect: pgDialect(), schema })
const mysql = sumak({ dialect: mysqlDialect(), schema })
const sqlite = sumak({ dialect: sqliteDialect(), schema })
const mssql = sumak({ dialect: mssqlDialect(), schema })

type Db = Parameters<typeof planMigration>[0]
type Tables = Record<string, any>
const steps = (db: Db, before: Tables, after: Tables, allowDestructive = false): string[] =>
  planMigration(db, before, after, { allowDestructive }).steps.map((s) => s.sql)

const id = integer().primaryKey()
const parent = () => integer().references("nodes", "id")
const nodes = (column: unknown): Tables => ({ nodes: { id, parent: column } })

describe("deferrable on a column", () => {
  it("prints after the actions on PostgreSQL and SQLite", () => {
    const after = nodes(parent().onDelete("CASCADE").deferrable({ initiallyDeferred: true }))
    const expected =
      'CREATE TABLE "nodes" ("id" integer PRIMARY KEY NOT NULL, "parent" integer REFERENCES "nodes"("id") ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED)'
    expect(steps(pg, {}, after)).toEqual([expected])
    expect(steps(sqlite, {}, after)).toEqual([expected])
  })

  it("prints the plain and the refused form", () => {
    expect(steps(pg, {}, nodes(parent().deferrable()))[0]).toContain(
      'REFERENCES "nodes"("id") DEFERRABLE)',
    )
    expect(steps(pg, {}, nodes(parent().deferrable(false)))[0]).toContain(
      'REFERENCES "nodes"("id") NOT DEFERRABLE)',
    )
  })

  it("is refused by name on MySQL and SQL Server, where false prints nothing", () => {
    for (const db of [mysql, mssql]) {
      expect(() => steps(db, {}, nodes(parent().deferrable()))).toThrow(
        UnsupportedDialectFeatureError,
      )
      expect(() => steps(db, {}, nodes(parent().deferrable()))).toThrow(/DEFERRABLE foreign key/)
      expect(steps(db, {}, nodes(parent().deferrable(false)))).toEqual(
        steps(db, {}, nodes(parent())),
      )
    }
  })

  it("needs a foreign key", () => {
    expect(() => integer().deferrable()).toThrow(InvalidSchemaError)
    expect(() => integer().deferrable()).toThrow(/call it after \.references\(\)/)
  })

  it("keeps the column type and takes no other option", () => {
    const column = integer().notNull().references("nodes", "id")
    expectTypeOf(column.deferrable()).toEqualTypeOf(column)
    // @ts-expect-error: there is no such option
    integer().references("nodes", "id").deferrable({ deferred: true })
  })
})

describe("deferrable on a unique constraint", () => {
  const users = (deferrable?: boolean | { initiallyDeferred?: boolean }): Tables => ({
    users: { id, seat: varchar(40).unique({ deferrable }) },
  })

  it("prints on PostgreSQL", () => {
    expect(steps(pg, {}, users({ initiallyDeferred: true }))).toEqual([
      'CREATE TABLE "users" ("id" integer PRIMARY KEY NOT NULL, "seat" varchar(40) UNIQUE DEFERRABLE INITIALLY DEFERRED)',
    ])
    const table = {
      seats: defineTable(
        "seats",
        { row: integer(), num: integer() },
        { constraints: { uniques: [{ name: "seat", columns: ["row", "num"], deferrable: true }] } },
      ),
    }
    expect(steps(pg, {}, table)).toEqual([
      'CREATE TABLE "seats" ("row" integer, "num" integer, CONSTRAINT "seat" UNIQUE ("row", "num") DEFERRABLE)',
    ])
  })

  it("is refused by name everywhere else", () => {
    for (const db of [mysql, sqlite, mssql]) {
      expect(() => steps(db, {}, users(true))).toThrow(/DEFERRABLE unique constraint/)
      expect(steps(db, {}, users(false))).toEqual(steps(db, {}, users()))
    }
  })

  it("replaces the constraint when it changes, behind the destructive gate", () => {
    expect(() => steps(pg, users(), users(true))).toThrow(/destructive/i)
    expect(steps(pg, users(), users(true), true)).toEqual([
      'ALTER TABLE "users" DROP CONSTRAINT "users_seat_key"',
      'ALTER TABLE "users" ADD CONSTRAINT "users_seat_key" UNIQUE ("seat") DEFERRABLE',
    ])
  })
})

describe("a foreign key that changes its deferral", () => {
  it("is altered in place on PostgreSQL, without the destructive gate", () => {
    const from = nodes(parent())
    const to = nodes(parent().deferrable({ initiallyDeferred: true }))
    expect(steps(pg, from, to)).toEqual([
      'ALTER TABLE "nodes" ALTER CONSTRAINT "nodes_parent_fkey" DEFERRABLE INITIALLY DEFERRED',
    ])
    expect(steps(pg, to, from)).toEqual([
      'ALTER TABLE "nodes" ALTER CONSTRAINT "nodes_parent_fkey" NOT DEFERRABLE',
    ])
  })

  it("is altered under its own name at table level", () => {
    const table = (deferrable?: true): Tables => ({
      nodes: defineTable(
        "nodes",
        { id, a: integer() },
        {
          constraints: {
            foreignKeys: [
              {
                name: "up",
                columns: ["a"],
                references: { table: "nodes", columns: ["id"] },
                deferrable,
              },
            ],
          },
        },
      ),
    })
    expect(steps(pg, table(), table(true))).toEqual([
      'ALTER TABLE "nodes" ALTER CONSTRAINT "up" DEFERRABLE',
    ])
  })

  it("is replaced when its action changes too", () => {
    const to = nodes(parent().onDelete("CASCADE").deferrable())
    expect(steps(pg, nodes(parent()), to, true)).toEqual([
      'ALTER TABLE "nodes" DROP CONSTRAINT "nodes_parent_fkey"',
      'ALTER TABLE "nodes" ADD CONSTRAINT "nodes_parent_fkey" FOREIGN KEY ("parent") REFERENCES "nodes" ("id") ON DELETE CASCADE DEFERRABLE',
    ])
  })

  it("rebuilds the table on SQLite", () => {
    const plan = steps(sqlite, nodes(parent()), nodes(parent().deferrable()), true)
    expect(plan[0]).toBe(
      'CREATE TABLE "__sumak_new_nodes" ("id" integer PRIMARY KEY NOT NULL, "parent" integer REFERENCES "nodes"("id") DEFERRABLE)',
    )
  })

  it("is written as NOT DEFERRABLE by the rebuild on SQLite when the schema takes it back", () => {
    expect(steps(sqlite, nodes(parent().deferrable()), nodes(parent()), true)[0]).toBe(
      'CREATE TABLE "__sumak_new_nodes" ("id" integer PRIMARY KEY NOT NULL, "parent" integer REFERENCES "nodes"("id") NOT DEFERRABLE)',
    )
  })

  it("takes the spellings of one state for equal", () => {
    expect(diffSchemas(nodes(parent()), nodes(parent().deferrable(false)))).toEqual([])
    expect(
      diffSchemas(
        nodes(parent().deferrable()),
        nodes(parent().deferrable({ initiallyDeferred: false })),
      ),
    ).toEqual([])
  })
})

describe("deferrable in the DDL builders", () => {
  it("prints from createTable and alterTable", () => {
    expect(
      compileDDL(
        pg,
        ddl(pg)
          .createTable("nodes")
          .addColumn("id", "integer", (c) => c.primaryKey())
          .addColumn("a", "integer", (c) =>
            c.references("nodes", "id").deferrable({ initiallyDeferred: true }).onDelete("CASCADE"),
          )
          .addUniqueConstraint("uq", ["a"], { deferrable: true })
          .build(),
      ).sql,
    ).toBe(
      'CREATE TABLE "nodes" ("id" integer PRIMARY KEY, "a" integer REFERENCES "nodes"("id") ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED, CONSTRAINT "uq" UNIQUE ("a") DEFERRABLE)',
    )
  })

  it("alters a constraint on PostgreSQL and throws elsewhere", () => {
    const node = ddl(pg)
      .alterTable("nodes")
      .alterConstraint("fk", { deferrable: { initiallyDeferred: true } })
      .build()
    expect(compileDDL(pg, node).sql).toBe(
      'ALTER TABLE "nodes" ALTER CONSTRAINT "fk" DEFERRABLE INITIALLY DEFERRED',
    )
    for (const db of [mysql, sqlite, mssql]) {
      expect(() => compileDDL(db, node)).toThrow(/ALTER CONSTRAINT/)
    }
  })
})

describe("deferrable in a snapshot", () => {
  it("survives the round trip", () => {
    const declared = defineSchema({
      tables: {
        nodes: defineTable(
          "nodes",
          {
            id,
            parent: parent().deferrable({ initiallyDeferred: true }),
            seat: text().unique({ deferrable: true }),
            a: integer(),
          },
          {
            constraints: {
              uniques: [{ name: "uq", columns: ["a", "id"], deferrable: true }],
              foreignKeys: [
                {
                  name: "fk",
                  columns: ["a"],
                  references: { table: "nodes", columns: ["id"] },
                  deferrable: true,
                },
              ],
            },
          },
        ),
      },
    })
    const stored = JSON.parse(stableJson(serializeSchema(declared, pgDialect()))) as ReturnType<
      typeof serializeSchema
    >
    expect(planMigration(pg, stored, declared).steps).toEqual([])
    const printed = (to: typeof declared) => planMigration(pg, {}, to).steps.map((s) => s.sql)
    expect(printed(schemaOfSnapshot(stored) as typeof declared)).toEqual(printed(declared))
  })
})
