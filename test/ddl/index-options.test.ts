import { describe, expect, it } from "vitest"

import { compileDDL, ddl, generateDDL } from "../../src/ddl.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidSchemaError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { column, sql } from "../../src/index.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { IndexDef } from "../../src/schema/table.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const dialects = {
  pg: () => pgDialect(),
  mysql: () => mysqlDialect(),
  sqlite: sqliteDialect,
  mssql: mssqlDialect,
} as const

const schemaWith = (index: IndexDef) =>
  defineSchema({
    casing: "snake_case",
    tables: {
      users: defineTable(
        "users",
        {
          id: serial().primaryKey(),
          emailAddr: text(),
          createdAt: integer(),
          fullName: text().name("display_name"),
        },
        { indexes: [index] },
      ),
    },
  })

function indexSql(dialect: keyof typeof dialects, index: IndexDef): string {
  const db = sumak({ dialect: dialects[dialect](), schema: schemaWith(index) })
  return generateDDL(db)[1]!.sql
}

describe("index options — PostgreSQL", () => {
  it("prints every option, with database names for keys that differ", () => {
    expect(
      indexSql("pg", {
        name: "i_all",
        unique: true,
        using: "btree",
        columns: [
          { expression: sql`lower(email_addr)`, opclass: "text_pattern_ops" },
          { column: "createdAt", direction: "desc", nulls: "first" },
          { column: "fullName", collate: "C", direction: "ASC", nulls: "last" },
        ],
        include: ["emailAddr"],
        with: { fillfactor: 70, fastupdate: false, buffering: "auto" },
        where: sql`display_name IS NOT NULL`,
      }),
    ).toBe(
      'CREATE UNIQUE INDEX "i_all" ON "users" USING btree ((lower(email_addr)) "text_pattern_ops", "created_at" DESC NULLS FIRST, "display_name" COLLATE "C" ASC NULLS LAST) INCLUDE ("email_addr") WITH (fillfactor = 70, fastupdate = false, buffering = \'auto\') WHERE display_name IS NOT NULL',
    )
  })

  it("maps the keys inside an expression and a schema-qualified opclass", () => {
    expect(
      indexSql("pg", {
        name: "i_expr",
        columns: [{ expression: column("emailAddr"), opclass: "public.text_ops" }],
      }),
    ).toBe('CREATE INDEX "i_expr" ON "users" (("email_addr") "public"."text_ops")')
  })

  it("quotes opclass and collation as identifiers", () => {
    const sqlText = indexSql("pg", {
      name: "i_q",
      columns: [{ column: "emailAddr", opclass: 'x" ); DROP TABLE users; --' }],
    })
    expect(sqlText).toContain('"x"" ); DROP TABLE users; --"')
  })

  it("escapes a string storage parameter and rejects an unsafe key", () => {
    expect(
      indexSql("pg", { name: "i_w", columns: ["emailAddr"], using: "gin", with: { a: "it's" } }),
    ).toContain("WITH (a = 'it''s')")
    expect(() =>
      indexSql("pg", { name: "i_w", columns: ["emailAddr"], with: { "a)": 1 } }),
    ).toThrow()
  })

  it("refuses an entry with both or neither of column and expression", () => {
    expect(() =>
      schemaWith({ name: "i", columns: [{ column: "emailAddr", expression: sql`x` }] }),
    ).toThrow(InvalidSchemaError)
    expect(() => schemaWith({ name: "i", columns: [{ nulls: "first" }] })).toThrow(
      InvalidSchemaError,
    )
  })

  it("refuses an INCLUDE column the table lacks", () => {
    expect(() => schemaWith({ name: "i", columns: ["emailAddr"], include: ["nope"] })).toThrow(
      /names column "nope"/,
    )
  })

  it("the ddl() builder takes include and with", () => {
    const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
    const node = ddl(db)
      .createIndex("i")
      .on("t")
      .columns([{ column: "a", nulls: "last" }])
      .include("b", "c")
      .with({ fillfactor: 80 })
      .build()
    expect((compileDDL(db, node) as { sql: string }).sql).toBe(
      'CREATE INDEX "i" ON "t" ("a" NULLS LAST) INCLUDE ("b", "c") WITH (fillfactor = 80)',
    )
  })
})

describe("index options — other dialects", () => {
  const cases: Record<
    string,
    { index: IndexDef; lacking: (keyof typeof dialects)[]; label: string }
  > = {
    include: {
      index: { name: "i", columns: ["emailAddr"], include: ["fullName"] },
      lacking: ["mysql", "sqlite"],
      label: "index INCLUDE columns",
    },
    opclass: {
      index: { name: "i", columns: [{ column: "emailAddr", opclass: "x" }] },
      lacking: ["mysql", "sqlite", "mssql"],
      label: "index operator class",
    },
    nulls: {
      index: { name: "i", columns: [{ column: "emailAddr", nulls: "last" }] },
      lacking: ["mysql", "sqlite", "mssql"],
      label: "index NULLS FIRST / LAST",
    },
    with: {
      index: { name: "i", columns: ["emailAddr"], with: { fillfactor: 70 } },
      lacking: ["mysql", "sqlite", "mssql"],
      label: "index storage parameters (WITH)",
    },
    prefix: {
      index: { name: "i", columns: [{ column: "emailAddr", prefix: 10 }] },
      lacking: ["pg", "sqlite", "mssql"],
      label: "index prefix length",
    },
    expression: {
      index: { name: "i", columns: [{ expression: sql`lower(email_addr)` }] },
      lacking: ["mssql"],
      label: "expression index",
    },
    collate: {
      index: { name: "i", columns: [{ column: "emailAddr", collate: "nocase" }] },
      lacking: ["mysql", "mssql"],
      label: "index column COLLATE",
    },
  }

  for (const [option, { index, lacking, label }] of Object.entries(cases)) {
    for (const dialect of lacking) {
      it(`${option} throws on ${dialect}`, () => {
        expect(() => indexSql(dialect, index)).toThrow(UnsupportedDialectFeatureError)
        expect(() => indexSql(dialect, index)).toThrow(`${label} is not supported in ${dialect}`)
      })
    }
  }

  it("MySQL prints the prefix length, an expression and the method after the columns", () => {
    expect(
      indexSql("mysql", {
        name: "i",
        using: "hash",
        columns: [
          { column: "emailAddr", prefix: 10, direction: "desc" },
          { expression: sql`lower(x)` },
        ],
      }),
    ).toBe("CREATE INDEX `i` ON `users` (`email_addr`(10) DESC, (lower(x))) USING HASH")
  })

  it("MySQL refuses a method other than BTREE or HASH and a prefix on an expression", () => {
    expect(() => indexSql("mysql", { name: "i", columns: ["emailAddr"], using: "gin" })).toThrow(
      /BTREE or HASH/,
    )
    expect(() =>
      indexSql("mysql", { name: "i", columns: [{ expression: sql`x`, prefix: 3 }] }),
    ).toThrow(/prefix/)
    expect(() =>
      indexSql("mysql", { name: "i", columns: [{ column: "emailAddr", prefix: 0 }] }),
    ).toThrow(/prefix/)
  })

  it("SQL Server prints INCLUDE", () => {
    expect(indexSql("mssql", { name: "i", columns: ["emailAddr"], include: ["fullName"] })).toBe(
      "CREATE INDEX [i] ON [users] ([email_addr]) INCLUDE ([display_name])",
    )
  })

  it("SQLite prints an expression and a COLLATE, and refuses a method", () => {
    expect(
      indexSql("sqlite", {
        name: "i",
        columns: [
          { expression: sql`lower(email_addr)` },
          { column: "fullName", collate: "nocase" },
        ],
      }),
    ).toBe('CREATE INDEX "i" ON "users" ((lower(email_addr)), "display_name" COLLATE "nocase")')
    expect(() => indexSql("sqlite", { name: "i", columns: ["emailAddr"], using: "gin" })).toThrow(
      UnsupportedDialectFeatureError,
    )
  })
})

describe("CREATE INDEX USING rejects non-identifier strings", () => {
  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({
      tables: { users: { id: serial().primaryKey(), tags: text().notNull() } },
    }),
  })

  it("accepts bare identifier (btree, gin, gist)", () => {
    const node = ddl(db).createIndex("idx").on("users").column("tags").using("gin").build()
    const r = compileDDL(db, node)
    expect(r.sql).toContain("USING gin")
  })

  it("rejects attacker-controlled strings with extra statements", () => {
    const node = ddl(db)
      .createIndex("idx")
      .on("users")
      .column("tags")
      .using("btree; DROP TABLE users--")
      .build()
    expect(() => compileDDL(db, node)).toThrow()
  })
})
