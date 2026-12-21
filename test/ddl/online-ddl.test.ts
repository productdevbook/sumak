import { describe, expect, it } from "vitest"

import type { DDLNode } from "../../src/ast/ddl-nodes.ts"
import { compileDDL, ddl } from "../../src/ddl.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidDdlError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({ tables: {} })
const pg = sumak({ dialect: pgDialect(), schema })
const others = [
  sumak({ dialect: mysqlDialect(), schema }),
  sumak({ dialect: sqliteDialect(), schema }),
  sumak({ dialect: mssqlDialect(), schema }),
]
const print = (node: DDLNode, db: Parameters<typeof compileDDL>[0] = pg): string =>
  compileDDL(db, node).sql

const create = ddl(pg).createIndex("ix").on("users").column("email")

describe("CONCURRENTLY", () => {
  it("prints on PostgreSQL and is ignored elsewhere", () => {
    expect(print(create.concurrently().build())).toBe(
      'CREATE INDEX CONCURRENTLY "ix" ON "users" ("email")',
    )
    expect(print(create.unique().concurrently().build())).toBe(
      'CREATE UNIQUE INDEX CONCURRENTLY "ix" ON "users" ("email")',
    )
    for (const db of others) {
      expect(print(create.concurrently().build(), db)).toBe(print(create.build(), db))
    }
  })

  it("is refused together with IF NOT EXISTS, which would keep an INVALID index", () => {
    const node = create.ifNotExists().concurrently().build()
    expect(() => print(node)).toThrow(InvalidDdlError)
    expect(() => print(node)).toThrow(/CONCURRENTLY and IF NOT EXISTS/)
  })

  it("drops an index, but never with CASCADE", () => {
    const drop = ddl(pg).dropIndex("ix").concurrently()
    expect(print(drop.build())).toBe('DROP INDEX CONCURRENTLY "ix"')
    expect(print(drop.ifExists().build())).toBe('DROP INDEX CONCURRENTLY IF EXISTS "ix"')
    expect(() => print(drop.cascade().build())).toThrow(InvalidDdlError)
  })
})

describe("VALIDATE CONSTRAINT", () => {
  it("prints on PostgreSQL and throws elsewhere", () => {
    const node = ddl(pg).alterTable("users").validateConstraint("users_min").build()
    expect(print(node)).toBe('ALTER TABLE "users" VALIDATE CONSTRAINT "users_min"')
    for (const db of others) expect(() => print(node, db)).toThrow(UnsupportedDialectFeatureError)
  })
})
