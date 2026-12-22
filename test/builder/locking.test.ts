import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { MysqlPrinter } from "../../src/printer/mysql.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { selectNode } from "../helpers/nodes.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      users: {
        id: serial().primaryKey(),
        name: text().notNull(),
      },
      posts: {
        id: serial().primaryKey(),
        title: text().notNull(),
      },
    },
  }),
})

describe("Row locking", () => {
  it("FOR UPDATE", () => {
    const q = db.selectFrom("users").select("id").lock({ mode: "update" }).toSQL()
    expect(q.sql).toContain("FOR UPDATE")
  })

  it("FOR SHARE", () => {
    const q = db.selectFrom("users").select("id").lock({ mode: "share" }).toSQL()
    expect(q.sql).toContain("FOR SHARE")
  })

  it("FOR NO KEY UPDATE", () => {
    const q = db.selectFrom("users").select("id").lock({ mode: "no_key_update" }).toSQL()
    expect(q.sql).toContain("FOR NO KEY UPDATE")
  })

  it("FOR KEY SHARE", () => {
    const q = db.selectFrom("users").select("id").lock({ mode: "key_share" }).toSQL()
    expect(q.sql).toContain("FOR KEY SHARE")
  })

  it("FOR UPDATE NOWAIT", () => {
    const q = db.selectFrom("users").select("id").lock({ mode: "update", noWait: true }).toSQL()
    expect(q.sql).toContain("FOR UPDATE NOWAIT")
  })

  it("FOR UPDATE SKIP LOCKED", () => {
    const q = db.selectFrom("users").select("id").lock({ mode: "update", skipLocked: true }).toSQL()
    expect(q.sql).toContain("FOR UPDATE SKIP LOCKED")
  })

  it("FOR SHARE SKIP LOCKED", () => {
    const q = db.selectFrom("users").select("id").lock({ mode: "share", skipLocked: true }).toSQL()
    expect(q.sql).toContain("FOR SHARE SKIP LOCKED")
  })

  it("FOR UPDATE OF <table> (PG multi-table lock scoping)", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .lock({ mode: "update", of: ["users"] })
      .toSQL()
    expect(q.sql).toContain('FOR UPDATE OF "users"')
  })

  it("FOR UPDATE OF <multiple tables>", () => {
    const q = db
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => users.id.eq(posts.id))
      .select(({ users }) => ({ id: users.id }))
      .lock({ mode: "update", of: ["users", "posts"], noWait: true })
      .toSQL()
    expect(q.sql).toContain('FOR UPDATE OF "users", "posts" NOWAIT')
  })

  it("MySQL supports FOR UPDATE", () => {
    const mydb = sumak({
      dialect: mysqlDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
      }),
    })
    const q = mydb.selectFrom("users").select("id").lock({ mode: "update" }).toSQL()
    expect(q.sql).toContain("FOR UPDATE")
  })

  it("MySQL supports FOR SHARE", () => {
    const mydb = sumak({
      dialect: mysqlDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
      }),
    })
    const q = mydb.selectFrom("users").select("id").lock({ mode: "share" }).toSQL()
    expect(q.sql).toContain("FOR SHARE")
  })

  it("MSSQL prints FOR UPDATE as table hints", () => {
    const msdb = sumak({
      dialect: mssqlDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
      }),
    })
    expect(msdb.selectFrom("users").select("id").lock({ mode: "update" }).toSQL().sql).toBe(
      "SELECT [id] FROM [users] WITH (UPDLOCK, ROWLOCK)",
    )
  })

  it("SQLite throws on FOR UPDATE", () => {
    const sldb = sumak({
      dialect: sqliteDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
      }),
    })
    expect(() => sldb.selectFrom("users").select("id").lock({ mode: "update" }).toSQL()).toThrow()
  })
})

describe("MySQL rejects PG-only lock modes", () => {
  it("forNoKeyUpdate throws", () => {
    const node = { ...selectNode("users"), lock: { mode: "NO KEY UPDATE" as const } }
    expect(() => new MysqlPrinter().print(node)).toThrow(UnsupportedDialectFeatureError)
  })

  it("forKeyShare throws", () => {
    const node = { ...selectNode("users"), lock: { mode: "KEY SHARE" as const } }
    expect(() => new MysqlPrinter().print(node)).toThrow(UnsupportedDialectFeatureError)
  })

  it("forUpdate still works", () => {
    const node = { ...selectNode("users"), lock: { mode: "UPDATE" as const } }
    const r = new MysqlPrinter().print(node)
    expect(r.sql).toContain("FOR UPDATE")
  })

  it("forShare still works", () => {
    const node = { ...selectNode("users"), lock: { mode: "SHARE" as const } }
    const r = new MysqlPrinter().print(node)
    expect(r.sql).toContain("FOR SHARE")
  })
})
