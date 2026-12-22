import { describe, expect, expectTypeOf, it } from "vitest"

import { compileDDL, generateDDL } from "../../src/builder/ddl/db.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { InvalidSchemaError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { fts5, sqliteDialect, textSearch } from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"

const posts = {
  id: integer().primaryKey(),
  title: text().notNull(),
  body: text(),
  ownerId: integer().notNull(),
}
const columns = { title: text().notNull(), body: text() }

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    posts,
    postsSearch: fts5(
      "postsSearch",
      { ...columns, ownerId: integer().notNull() },
      { content: "posts", unindexed: ["ownerId"], tokenize: "porter unicode61", prefix: [2, 3] },
    ),
    notes: fts5("notes", { label: text().notNull() }, { detail: "column", columnsize: false }),
  },
})
const db = sumak({ dialect: sqliteDialect(), schema })

const CREATE_SEARCH = `CREATE VIRTUAL TABLE "postsSearch" USING fts5("title", "body", "owner_id" UNINDEXED, content='posts', content_rowid='id', tokenize='porter unicode61', prefix='2 3')`

describe("queries on an FTS5 table", () => {
  it("search it, with the rowid as a column", () => {
    const query = db
      .selectFrom("postsSearch")
      .select("rowid", "ownerId")
      .where(({ postsSearch }) => textSearch([postsSearch.body], "sqlite"))
    expect(query.toSQL()).toMatchObject({
      sql: `SELECT "rowid", "owner_id" AS "ownerId" FROM "postsSearch" WHERE ("body" MATCH ('"' || replace(replace(?, '"', '""'), ' ', '" "') || '"'))`,
      params: ["sqlite"],
    })
    expectTypeOf<Awaited<ReturnType<typeof query.many>>>().toEqualTypeOf<
      { rowid: number; ownerId: number }[]
    >()
  })

  it("search several columns by their database names, under an alias too", () => {
    const filter = `('{"title" "owner_id"} : (' || ('"' || replace(replace(?, '"', '""'), ' ', '" "') || '"') || ')')`
    expect(
      db
        .selectFrom("postsSearch")
        .select("rowid")
        .where(({ postsSearch: s }) => textSearch([s.title, s.ownerId], "a"))
        .toSQL().sql,
    ).toBe(`SELECT "rowid" FROM "postsSearch" WHERE ("postsSearch" MATCH ${filter})`)
    expect(
      db
        .selectFrom("posts")
        .innerJoin("postsSearch", "s", ({ posts, s }) => posts.id.eq(s.rowid))
        .select(({ posts }) => ({ id: posts.id }))
        .where(({ s }) => textSearch([s.title, s.ownerId], "a"))
        .toSQL().sql,
    ).toContain(`WHERE ("s"."postsSearch" MATCH ${filter})`)
    expect(
      db
        .deleteFrom("postsSearch")
        .where(({ postsSearch: s }) => textSearch([s.title, s.ownerId], "a"))
        .toSQL().sql,
    ).toBe(`DELETE FROM "postsSearch" WHERE ("postsSearch" MATCH ${filter})`)
  })

  it("refuse a search over the columns of two tables", () => {
    const query = db
      .selectFrom("notes")
      .innerJoin("postsSearch", ({ notes, postsSearch }) => notes.rowid.eq(postsSearch.rowid))
      .select(({ notes }) => ({ id: notes.rowid }))
      .where(({ notes, postsSearch }) => textSearch([notes.label, postsSearch.title], "a"))
    expect(() => query.toSQL()).toThrow("columns of one FTS5 table")
  })

  it("list the rowid for *, which SQLite leaves out of it", () => {
    const query = db.selectFrom("notes").selectAll()
    expect(query.toSQL().sql).toBe('SELECT "notes"."rowid", "notes"."label" FROM "notes"')
  })

  it("write to it without a rowid", () => {
    expect(db.insertInto("notes").values({ label: "a" }).toSQL().sql).toBe(
      'INSERT INTO "notes" ("label") VALUES (?)',
    )
  })
})

describe("the DDL of an FTS5 table", () => {
  it("comes after the tables, with the triggers that keep it in step", () => {
    const texts = generateDDL(db).map((q) => q.sql)
    expect(texts[0]).toMatch(/^CREATE TABLE "posts" /)
    expect(texts.slice(1)).toEqual([
      CREATE_SEARCH,
      'CREATE TRIGGER "postsSearch_ai" AFTER INSERT ON "posts" FOR EACH ROW\nBEGIN\n' +
        'INSERT INTO "postsSearch" ("rowid", "title", "body", "owner_id") VALUES (NEW."id", NEW."title", NEW."body", NEW."owner_id");\nEND',
      'CREATE TRIGGER "postsSearch_ad" AFTER DELETE ON "posts" FOR EACH ROW\nBEGIN\n' +
        `INSERT INTO "postsSearch" ("postsSearch", "rowid", "title", "body", "owner_id") VALUES ('delete', OLD."id", OLD."title", OLD."body", OLD."owner_id");\nEND`,
      'CREATE TRIGGER "postsSearch_au" AFTER UPDATE ON "posts" FOR EACH ROW\nBEGIN\n' +
        `INSERT INTO "postsSearch" ("postsSearch", "rowid", "title", "body", "owner_id") VALUES ('delete', OLD."id", OLD."title", OLD."body", OLD."owner_id");\n` +
        'INSERT INTO "postsSearch" ("rowid", "title", "body", "owner_id") VALUES (NEW."id", NEW."title", NEW."body", NEW."owner_id");\nEND',
      'CREATE VIRTUAL TABLE "notes" USING fts5("label", detail=column, columnsize=0)',
    ])
  })

  it("takes IF NOT EXISTS on the table and its triggers", () => {
    const texts = generateDDL(db, { ifNotExists: true }).map((q) => q.sql)
    expect(
      texts.filter((t) => !/^CREATE (?:VIRTUAL )?(?:TABLE|TRIGGER) IF NOT EXISTS /.test(t)),
    ).toEqual([])
  })

  it("quotes what an option holds", () => {
    const node = {
      type: "create_virtual_table",
      table: { type: "table_ref", name: 'a"b' },
      columns: ['c"d'],
      options: { tokenize: "unicode61 tokenchars '-_'" },
    } as const
    expect(compileDDL(db, node).sql).toBe(
      `CREATE VIRTUAL TABLE "a""b" USING fts5("c""d", tokenize='unicode61 tokenchars ''-_''')`,
    )
  })

  it("is refused on every other database", () => {
    for (const dialect of [pgDialect(), mysqlDialect(), mssqlDialect()]) {
      const other = sumak({
        dialect,
        schema: defineSchema({ tables: { notes: fts5("notes", { label: text() }) } }),
      })
      expect(() => generateDDL(other)).toThrow(UnsupportedDialectFeatureError)
    }
  })
})

describe("fts5()", () => {
  const refused = (make: () => unknown, message: string): void => {
    expect(make).toThrow(InvalidSchemaError)
    expect(make).toThrow(message)
  }

  it("refuses what an FTS5 column cannot have", () => {
    const cases = {
      "a primary key": integer().primaryKey(),
      "serial()": serial(),
      "a unique constraint": text().unique(),
      "a foreign key": integer().references("posts", "id"),
      "a check": integer().check(sql`n > 0`),
      "a default": text().defaultTo("x"),
      "a comment": text().comment("x"),
    }
    for (const [message, column] of Object.entries(cases)) {
      refused(() => fts5("search", { n: column }), `column "n" cannot have ${message}`)
    }
  })

  it("refuses the names SQLite uses itself, and a table without columns", () => {
    for (const name of ["rowid", "Rank", "search"]) {
      refused(() => fts5("search", { [name]: text() }), `cannot be named "${name}"`)
      refused(() => fts5("search", { a: text().name(name) }), `cannot be named "${name}"`)
    }
    refused(() => fts5("search", {}), "needs a column")
  })

  it("refuses options that say nothing or cannot be", () => {
    refused(() => fts5("s", columns, { content: "" }), "contentless")
    refused(() => fts5("s", columns, { sync: false }), "need content")
    refused(() => fts5("s", columns, { contentRowid: "id" }), "need content")
    refused(() => fts5("s", columns, { tokenize: " " }), "tokenize is empty")
    refused(() => fts5("s", columns, { prefix: [0] }), "whole numbers from 1 to 999")
    // @ts-expect-error not a column of the table
    refused(() => fts5("s", columns, { unindexed: ["other"] }), 'unindexed names "other"')
    // @ts-expect-error not a value of detail
    refused(() => fts5("s", columns, { detail: "some" }), "detail is")
  })

  it("checks the table it indexes when the schema is defined", () => {
    const define = (source: Record<string, any>, search: any) => () =>
      defineSchema({ tables: { posts: source, search } })
    refused(define(posts, fts5("search", columns, { content: "post" })), 'content names "post"')
    refused(define(posts, fts5("search", columns, { content: "search" })), "not a plain table")
    refused(
      define(posts, fts5("search", { text: text() }, { content: "posts" })),
      'column "text" is not a column of "posts"',
    )
    refused(
      define({ ...posts, id: text().primaryKey() }, fts5("search", columns, { content: "posts" })),
      "has no primary key of one integer column",
    )
    refused(
      define(posts, fts5("search", columns, { content: "posts", contentRowid: "no" })),
      'contentRowid names "no"',
    )
    refused(
      define(posts, fts5("search", { title: text().name("other") }, { content: "posts" })),
      "leave out .name()",
    )
  })

  it("finds a key declared as a constraint, and the names of the columns", () => {
    const named = defineSchema({
      tables: {
        posts: defineTable(
          "posts",
          { id: integer().name("post_id"), body: text().name("post_body") },
          { constraints: { primaryKey: ["id"] } },
        ),
        search: fts5("search", { body: text() }, { content: "posts", sync: false }),
      },
    })
    const texts = generateDDL(sumak({ dialect: sqliteDialect(), schema: named })).map((q) => q.sql)
    expect(texts.slice(1)).toEqual([
      `CREATE VIRTUAL TABLE "search" USING fts5("post_body", content='posts', content_rowid='post_id')`,
    ])
  })
})
