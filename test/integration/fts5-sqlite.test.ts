import { createRequire } from "node:module"

import { beforeEach, describe, expect, it } from "vitest"

import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { generateSchemaCode, introspect } from "../../src/introspect/index.ts"
import { liveDifferences } from "../../src/migrate/live-differences.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../src/migrate/runner.ts"
import type { MigrationOptions } from "../../src/migrate/runner.ts"
import { multiTenant } from "../../src/plugin/factories.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { AnySchema } from "../../src/schema/define-schema.ts"
import { fts5, highlight, sqliteDialect, textRank, textSearch } from "../../src/sqlite.ts"
import type { Fts5Options } from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"
import { testDb } from "../../src/testing.ts"
import { loadGenerated } from "../helpers/generated-module.ts"

type Database = BetterSqlite3Database & { exec(sql: string): void }
const Database = createRequire(import.meta.url)("better-sqlite3") as new (path: string) => Database

const posts = {
  id: integer().primaryKey(),
  ownerId: integer().notNull().defaultTo(1),
  title: text().notNull(),
  body: text().notNull(),
}
const words = { title: text().notNull(), body: text().notNull() }

const schemaOf = (options: Fts5Options<"title" | "body"> = {}, checked = false) =>
  defineSchema({
    casing: "snake_case",
    tables: {
      posts: {
        ...posts,
        ownerId: checked ? posts.ownerId.check(sql`owner_id > 0`) : posts.ownerId,
      },
      search: fts5("search", words, { content: "posts", ...options }),
    },
  })
const bare = defineSchema({ casing: "snake_case", tables: { posts } })

let raw: Database
beforeEach(() => {
  raw = new Database(":memory:")
})

const dbOf = <S extends AnySchema>(schema: S) =>
  sumak({ dialect: sqliteDialect(), driver: betterSqlite3Driver(raw), schema })

const rows = (text: string) => betterSqlite3Driver(raw).query(text, [])
const found = async (word: string, column = "body", table = "search") =>
  (
    await rows(
      `SELECT rowid AS id FROM ${table} WHERE ${table} MATCH '${column}:${word}' ORDER BY rowid`,
    )
  ).map((r) => r.id)
const objects = async () =>
  (
    await rows(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' OR sql LIKE 'CREATE VIRTUAL%' ORDER BY name",
    )
  ).map((r) => r.name)

const live = async (schema: AnySchema, options: MigrationOptions = {}) => {
  const db = dbOf(schema)
  const read = await readLiveSchema(db, schema, { renames: options.renames })
  const plan = planMigration(db, read.before, schema, { allowDestructive: true, ...options })
  return { db, read, sql: plan.steps.map((s) => s.sql) }
}
const push = async (schema: AnySchema, options: MigrationOptions = {}) => {
  const { db, read } = await live(schema, options)
  await applyMigration(db, read.before, schema, options)
}
const clean = async (schema: AnySchema) => {
  const { read, sql: steps } = await live(schema)
  expect(steps).toEqual([])
  expect(read.removals).toEqual([])
  expect(read.warnings).toEqual([])
  raw.exec("INSERT INTO search (search, rank) VALUES ('integrity-check', 1)")
}

const ALL = ["search", "search_ad", "search_ai", "search_au"]
const seed = (): void =>
  raw.exec(
    "INSERT INTO posts (id, title, body) VALUES (3, 'one', 'a quick fox'), (8, 'two', 'a slow dog')",
  )

describe("an FTS5 table on another one", () => {
  it("is searched, ranked and highlighted, and follows every write", async () => {
    const db = await testDb(schemaOf(), raw)
    await db
      .insertInto("posts")
      .values([
        { id: 3, title: "one", body: "a quick fox" },
        { id: 8, title: "two", body: "a slow dog" },
      ])
      .exec()
    const search = (word: string) =>
      db
        .selectFrom("search")
        .select(({ search }) => {
          const match = textSearch([search.body], word)
          return {
            id: search.rowid,
            ranked: textRank(match).gt(0),
            text: highlight(match, { column: 1, start: "<", stop: ">" }),
          }
        })
        .where(({ search }) => textSearch([search.body], word))
        .many()
    expect(await search("fox")).toMatchObject([{ id: 3, text: "a quick <fox>" }])
    await db
      .update("posts")
      .set({ body: "a quick cat" })
      .where(({ posts }) => posts.id.eq(3))
      .exec()
    expect(await search("fox")).toEqual([])
    expect(await search("cat")).toMatchObject([{ id: 3 }])
    await db
      .deleteFrom("posts")
      .where(({ posts }) => posts.id.eq(8))
      .exec()
    expect(await search("dog")).toEqual([])
    expect(await db.selectFrom("search").selectAll().many()).toEqual([
      { rowid: 3, title: "one", body: "a quick cat" },
    ])
    await clean(schemaOf())
  })

  it("holds the rows that were there, and leaves no other difference", async () => {
    await push(bare)
    seed()
    await push(schemaOf())
    expect(await found("dog")).toEqual([8])
    expect(await objects()).toEqual(ALL)
    await clean(schemaOf())
  })

  it("is made anew for another option", async () => {
    await push(schemaOf())
    seed()
    expect(await found("foxes")).toEqual([])
    const next = schemaOf({ tokenize: "porter", prefix: [2], detail: "column" })
    const { read } = await live(next)
    expect(read.removals).toEqual([])
    await push(next)
    expect(await found("foxes")).toEqual([3])
    await clean(next)
  })

  it("survives a rebuild of the table it indexes", async () => {
    await push(schemaOf())
    seed()
    const next = schemaOf({}, true)
    expect((await live(next)).sql.join("\n")).toContain("__sumak_new_posts")
    await push(next)
    raw.exec("UPDATE posts SET body = 'a bird' WHERE id = 3")
    expect(await found("bird")).toEqual([3])
    expect(await found("dog")).toEqual([8])
    expect(await objects()).toEqual(ALL)
    await clean(next)
  })

  it("follows a rename of the table, of a column and of its own", async () => {
    await push(schemaOf())
    seed()
    const next = defineSchema({
      casing: "snake_case",
      tables: {
        articles: { ...posts, body: text().notNull().name("content_text") },
        lookup: fts5("lookup", words, { content: "articles" }),
      },
    })
    const renames = {
      tables: { posts: "articles", search: "lookup" },
      columns: { "articles.body": "content_text" },
    }
    expect((await live(next, { renames })).read.removals).toEqual([])
    await push(next, { renames })
    expect(await found("fox", "content_text", "lookup")).toEqual([3])
    raw.exec("DELETE FROM articles WHERE id = 3")
    expect(await found("fox", "content_text", "lookup")).toEqual([])
    expect(await objects()).toEqual(["lookup", "lookup_ad", "lookup_ai", "lookup_au"])
    expect((await live(next)).sql).toEqual([])
  })

  it("is a removal with its triggers when the schema lacks it", async () => {
    await push(schemaOf())
    const { read } = await live(bare)
    expect(read.removals).toContain("table search")
    await expect(push(bare)).rejects.toThrow("DROP TABLE search")
    await push(bare, { allowDestructive: true })
    expect(await objects()).toEqual([])
    seed()
    expect((await live(bare)).sql).toEqual([])
  })

  it("gets a lost trigger back and is indexed again", async () => {
    await push(schemaOf())
    raw.exec("DROP TRIGGER search_ai")
    seed()
    expect(await found("fox")).toEqual([])
    const { db, read } = await live(schemaOf())
    expect(liveDifferences(db, read, schemaOf())).toContain(
      "trigger search_ai on posts is missing in live",
    )
    await push(schemaOf())
    expect(await found("fox")).toEqual([3])
    await clean(schemaOf())
  })

  it("leaves the triggers alone that sync: false says are yours", async () => {
    await push(schemaOf({ sync: false }))
    raw.exec("CREATE TRIGGER search_ai AFTER INSERT ON posts BEGIN SELECT 1; END")
    expect((await live(schemaOf({ sync: false }))).sql).toEqual([])
  })

  it("returns only the rows of the tenant", async () => {
    await push(schemaOf())
    seed()
    raw.exec("INSERT INTO posts (id, owner_id, title, body) VALUES (9, 2, 'x', 'a red fox')")
    const db = sumak({
      dialect: sqliteDialect(),
      driver: betterSqlite3Driver(raw),
      schema: schemaOf(),
      plugins: [multiTenant({ tables: ["posts"], column: "ownerId", tenantId: 2 })],
    })
    const mine = await db
      .selectFrom("search")
      .select("rowid")
      .where(({ search }) => textSearch([search.body], "fox"))
      .many()
    expect(mine).toEqual([{ rowid: 9 }])
  })
})

describe("the text of a search", () => {
  const search = async (
    words: string,
    {
      columns = ["title", "body"],
      mode,
    }: { columns?: ("title" | "body")[]; mode?: "boolean" } = {},
  ) => {
    const rows = await dbOf(schemaOf())
      .selectFrom("search")
      .select("rowid")
      .where(({ search }) =>
        textSearch(
          columns.map((c) => search[c]),
          words,
          { mode },
        ),
      )
      .orderBy("rowid")
      .many()
    return rows.map((r) => r.rowid)
  }

  beforeEach(async () => {
    await push(schemaOf())
    seed()
    raw.exec(`
      INSERT INTO posts (id, title, body) VALUES (9, 'fox', 'NOT a dog, it''s a "wolf"');
      INSERT INTO posts (id, title, body) VALUES (12, 'secret', 'one-off');
    `)
  })

  it("is looked for in every column that is given", async () => {
    expect(await search("fox")).toEqual([3, 9])
    expect(await search("fox", { columns: ["body"] })).toEqual([3])
    expect(await search("fox", { columns: ["title"] })).toEqual([9])
    expect(await search("one fox")).toEqual([3])
  })

  it("is words and not FTS5 syntax", async () => {
    expect(await search("one OR two")).toEqual([])
    expect(await search("qui*")).toEqual([])
    expect(await search("not dog")).toEqual([9])
    expect(await search('it\'s  "wolf" ')).toEqual([9])
    expect(await search("one-off")).toEqual([12])
    expect(await search("title:secret")).toEqual([])
    expect(await search("zebra) OR title:(secret", { columns: ["body"] })).toEqual([])
    for (const text of ["", " ", '"', "(", "*", "-", "a AND", "NEAR(", "^", "{x}:"]) {
      await expect(search(text), text).resolves.toBeInstanceOf(Array)
    }
  })

  it('is FTS5 syntax in the mode "boolean"', async () => {
    expect(await search("one OR two", { mode: "boolean" })).toEqual([3, 8, 12])
    expect(await search("qui*", { mode: "boolean" })).toEqual([3])
    await expect(search("a AND", { mode: "boolean" })).rejects.toThrow()
  })
})

describe("an FTS5 table that holds its text", () => {
  const notes = (columns: any, options: Fts5Options = {}): AnySchema =>
    defineSchema({ tables: { notes: fts5("notes", columns, options) } })

  it("keeps its rows and rowids when it changes", async () => {
    await push(notes({ a: text(), b: text() }))
    raw.exec("INSERT INTO notes (rowid, a, b) VALUES (5, 'fox', 'dog')")
    raw.exec("INSERT INTO notes (a, b) VALUES ('cat', 'cow')")
    const after = notes({ a: text(), c: text() }, { tokenize: "trigram", unindexed: ["a"] })
    const renames = { columns: { "notes.b": "c" } }
    expect((await live(after, { renames })).read.removals).toEqual([])
    await push(after, { renames })
    expect(await rows("SELECT rowid, a, c FROM notes")).toEqual([
      { rowid: 5, a: "fox", c: "dog" },
      { rowid: 6, a: "cat", c: "cow" },
    ])
    expect((await live(after)).sql).toEqual([])
    expect(
      (await rows("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE '%sumak%'"))[0],
    ).toEqual({ n: 0 })
  })

  it("leaves a trigger alone that fills it and has the name of one fts5() makes", async () => {
    const tables = { posts, notes: fts5("notes", { a: text() }) }
    const schema = defineSchema({ casing: "snake_case", tables })
    await push(schema)
    raw.exec(
      "CREATE TRIGGER notes_ai AFTER INSERT ON posts BEGIN INSERT INTO notes (rowid, a) VALUES (NEW.id, NEW.body); END",
    )
    expect(await live(schema)).toMatchObject({ sql: [], read: { removals: [] } })
    const managed = schema.triggers(() => [])
    expect((await live(managed)).read.removals).toEqual(["trigger notes_ai on posts"])
  })

  it("lists a dropped column as a removal", async () => {
    await push(notes({ a: text(), b: text() }))
    const { read } = await live(notes({ a: text() }))
    expect(read.removals).toEqual(["column notes.b"])
    await expect(push(notes({ a: text() }))).rejects.toThrow("DROP COLUMN notes.b")
  })
})

describe("introspection of FTS5 tables", () => {
  it("comes back as the same database, without the shadow tables", async () => {
    await push(schemaOf({ tokenize: "porter", unindexed: ["title"] }))
    raw.exec(`
      CREATE VIRTUAL TABLE notes USING fts5(a, b UNINDEXED, prefix='2 3');
      CREATE VIRTUAL TABLE by_hand USING fts5(title, content='posts', content_rowid='id');
      CREATE TRIGGER by_hand_ai AFTER INSERT ON posts BEGIN
        INSERT INTO by_hand (rowid, title) VALUES (new.id, new.title);
      END;
      CREATE VIRTUAL TABLE contentless USING fts5(x, content='');
    `)
    const read = await introspect(betterSqlite3Driver(raw), "sqlite")
    expect(read.tables.map((t) => t.name)).toEqual(["by_hand", "notes", "posts", "search"])
    expect(read.triggers?.map((t) => t.name)).toEqual(["by_hand_ai"])
    expect(read.warnings).toEqual([
      'FTS5 table "contentless" is left out: it is contentless, so its columns return NULL',
    ])
    const code = generateSchemaCode(read)
    expect(code).toContain('import { fts5 } from "sumak/sqlite"')
    expect(code).toContain('{ content: "posts", sync: false }')
    const { schema } = await loadGenerated(code)
    expect((await live(schema)).sql).toEqual([])

    raw = new Database(":memory:")
    await push(schema)
    expect(generateSchemaCode(await introspect(betterSqlite3Driver(raw), "sqlite"))).toBe(code)
  })
})
