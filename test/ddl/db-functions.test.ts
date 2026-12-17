import { describe, expect, it } from "vitest"

import { compileDDL, ddl, generateDDL } from "../../src/ddl.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { SumakError } from "../../src/errors.ts"
import { multiTenant } from "../../src/plugin/factories.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    posts: { id: serial().primaryKey(), title: text().notNull(), tenant_id: integer().notNull() },
  },
})

describe("ddl(), compileDDL() and generateDDL()", () => {
  const pg = sumak({ dialect: pgDialect(), schema })
  const mysql = sumak({ dialect: mysqlDialect(), schema })

  it("ddl(db) builds for the dialect of db and compileDDL(db, node) prints it", () => {
    const drop = (db: typeof pg | typeof mysql) =>
      compileDDL(db, ddl(db).dropTable("posts").ifExists().build()).sql
    expect(drop(pg)).toBe('DROP TABLE IF EXISTS "posts"')
    expect(drop(mysql)).toBe("DROP TABLE IF EXISTS `posts`")
  })

  it("generateDDL(db) creates the tables of the schema of db", () => {
    expect(generateDDL(pg).map((q) => q.sql)).toEqual([
      'CREATE TABLE "posts" ("id" serial PRIMARY KEY NOT NULL, "title" text NOT NULL, "tenant_id" integer NOT NULL)',
    ])
    expect(generateDDL(pg, { ifNotExists: true })[0]!.sql).toContain("CREATE TABLE IF NOT EXISTS")
  })

  it("the SELECT inside CREATE VIEW goes through the plugins of db", () => {
    const scoped = sumak({
      dialect: pgDialect(),
      schema,
      plugins: [multiTenant({ tables: ["posts"], tenantId: 7 })],
    })
    const select = scoped.selectFrom("posts").select("id").build()
    expect(compileDDL(scoped, ddl(scoped).createView("v").asSelect(select).build())).toEqual({
      sql: 'CREATE VIEW "v" AS SELECT "id" FROM "posts" WHERE ("tenant_id" = $1)',
      params: [7],
    })
  })

  it("db.compile() refuses a DDL node and says where to go", () => {
    const node = ddl(pg).dropTable("posts").build()
    expect(() => pg.compile(node as never)).toThrow(SumakError)
    expect(() => pg.compile(node as never)).toThrow(/compileDDL\(db, node\) from "sumak\/ddl"/)
  })

  it("the instance has no DDL methods of its own", () => {
    for (const name of ["schema", "generateDDL", "compileDDL"]) {
      expect(name in pg, name).toBe(false)
    }
  })
})
