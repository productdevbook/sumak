import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { generateDDL } from "../../src/builder/ddl/db.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

const mood = namedEnum("ge_mood", ["sad", "it's ok", "$sumak$"])
const level = namedEnum("ge_ns.level", ["low", "high"])

const schema = defineSchema({
  schemas: ["ge_ns"],
  enums: [mood, level],
  tables: {
    ge_people: {
      id: serial().primaryKey(),
      mood: mood.column().notNull(),
      level: level.column(),
    },
  },
})

let pg: PGlite

beforeAll(async () => {
  pg = await sharedPglite()
})

afterAll(async () => {
  await pg?.close()
})

describe("generateDDL with a namedEnum", () => {
  it("prints CREATE TYPE after the namespaces and before the tables", () => {
    expect(generateDDL(sumak({ dialect: pgDialect(), schema })).map((q) => q.sql)).toEqual([
      'CREATE SCHEMA "ge_ns"',
      `CREATE TYPE "ge_mood" AS ENUM ('sad', 'it''s ok', '$sumak$')`,
      `CREATE TYPE "ge_ns"."level" AS ENUM ('low', 'high')`,
      'CREATE TABLE "ge_people" ("id" serial PRIMARY KEY NOT NULL, "mood" ge_mood NOT NULL, "level" "ge_ns"."level")',
    ])
  })

  it("prints no type on a database without them", () => {
    const plain = defineSchema({
      enums: [mood],
      tables: { ge_people: { id: serial().primaryKey(), mood: mood.column() } },
    })
    for (const dialect of [mysqlDialect(), sqliteDialect()]) {
      const sql = generateDDL(sumak({ dialect, schema: plain })).map((q) => q.sql)
      expect(sql).toHaveLength(1)
      expect(sql[0]).toMatch(/^CREATE TABLE/)
    }
  })

  it("creates a table that holds the enum, and runs again with ifNotExists", async () => {
    const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })
    for (const q of generateDDL(db)) await pg.exec(q.sql)
    for (const q of generateDDL(db, { ifNotExists: true })) await pg.exec(q.sql)
    const row = await db
      .insertInto("ge_people")
      .values({ mood: "it's ok", level: "high" })
      .returning("mood", "level")
      .one()
    expect(row).toEqual({ mood: "it's ok", level: "high" })
  })
})
