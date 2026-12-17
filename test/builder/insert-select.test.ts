import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      users: {
        id: serial().primaryKey(),
        name: text().notNull(),
        age: integer(),
      },
      archive: {
        id: serial().primaryKey(),
        name: text().notNull(),
        age: integer(),
      },
    },
  }),
})

const smallTables = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull() },
    archive: { id: serial().primaryKey(), name: text().notNull() },
  },
})

describe("INSERT ... SELECT", () => {
  it("INSERT ... SELECT builds a select source", () => {
    const q = db
      .insertInto("archive")
      .fromSelect(["name", "age"], db.selectFrom("users").select("name", "age"))
      .build()
    expect(q.source).toBeDefined()
    expect(q.source!.type).toBe("select")
  })

  it("INSERT ... SELECT in PG", () => {
    const q = db
      .insertInto("archive")
      .fromSelect(["name", "age"], db.selectFrom("users").select("name", "age"))
      .toSQL()
    expect(q.sql).toContain("INSERT INTO")
    expect(q.sql).toContain("SELECT")
    expect(q.sql).not.toContain("VALUES")
  })

  it("INSERT ... SELECT in MySQL", () => {
    const mydb = sumak({ dialect: mysqlDialect(), schema: smallTables })
    const q = mydb
      .insertInto("archive")
      .fromSelect(["name"], mydb.selectFrom("users").select("name"))
      .toSQL()
    expect(q.sql).toContain("INSERT INTO")
    expect(q.sql).toContain("SELECT")
  })

  it("INSERT ... SELECT in SQLite", () => {
    const sldb = sumak({ dialect: sqliteDialect(), schema: smallTables })
    const q = sldb
      .insertInto("archive")
      .fromSelect(["name"], sldb.selectFrom("users").select("name"))
      .toSQL()
    expect(q.sql).toContain("INSERT INTO")
    expect(q.sql).toContain("SELECT")
  })

  it("INSERT ... SELECT in MSSQL", () => {
    const msdb = sumak({ dialect: mssqlDialect(), schema: smallTables })
    const q = msdb
      .insertInto("archive")
      .fromSelect(["name"], msdb.selectFrom("users").select("name"))
      .toSQL()
    expect(q.sql).toContain("INSERT INTO")
    expect(q.sql).toContain("SELECT")
  })
})

describe("INSERT ... DEFAULT VALUES", () => {
  it("DEFAULT VALUES sets the flag on the node", () => {
    const q = db.insertInto("users").defaultValues().build()
    expect(q.defaultValues).toBe(true)
  })

  it("DEFAULT VALUES in PG", () => {
    const q = db.insertInto("users").defaultValues().toSQL()
    expect(q.sql).toContain("DEFAULT VALUES")
    expect(q.sql).not.toContain("VALUES (")
  })

  it("DEFAULT VALUES in MSSQL", () => {
    const msdb = sumak({ dialect: mssqlDialect(), schema: smallTables })
    const q = msdb.insertInto("users").defaultValues().toSQL()
    expect(q.sql).toContain("DEFAULT VALUES")
  })
})
