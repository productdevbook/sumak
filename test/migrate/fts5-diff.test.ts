import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { InvalidMigrationPlanError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { DestructiveMigrationError } from "../../src/migrate/diff.ts"
import type { DiffOptions, SchemaLike } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { serializeSchema, stableJson } from "../../src/migrate/snapshot.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { AnySchema } from "../../src/schema/define-schema.ts"
import { fts5, sqliteDialect } from "../../src/sqlite.ts"
import type { Fts5Options } from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"

const posts = { id: integer().primaryKey(), title: text(), body: text() }

const indexed = (options: Fts5Options<"title"> = {}) =>
  defineSchema({
    tables: { posts, search: fts5("search", { title: text() }, { content: "posts", ...options }) },
  })
const own = (columns: any, options: Fts5Options = {}): AnySchema =>
  defineSchema({ tables: { posts, notes: fts5("notes", columns, options) } })
const bare = defineSchema({ tables: { posts } })

const plan = (
  before: SchemaLike | ReturnType<typeof serializeSchema>,
  after: SchemaLike,
  options: DiffOptions = {},
): string[] =>
  planMigration(
    sumak({ dialect: sqliteDialect(), schema: bare }),
    before,
    after,
    options,
  ).steps.map((s) => s.sql.split("\n")[0]!)

const REBUILD = `INSERT INTO "search" ("search") VALUES ('rebuild')`
const CREATE = `CREATE VIRTUAL TABLE "search" USING fts5("title", content='posts', content_rowid='id')`
const TRIGGERS = [
  'CREATE TRIGGER "search_ai" AFTER INSERT ON "posts" FOR EACH ROW',
  'CREATE TRIGGER "search_ad" AFTER DELETE ON "posts" FOR EACH ROW',
  'CREATE TRIGGER "search_au" AFTER UPDATE ON "posts" FOR EACH ROW',
]
const DROPS = ["ai", "ad", "au"].map((s) => `DROP TRIGGER IF EXISTS "search_${s}"`)

describe("an FTS5 table on another one", () => {
  it("is created after it, and filled when the table was there", () => {
    expect(plan({}, indexed()).slice(1)).toEqual([CREATE, ...TRIGGERS])
    expect(plan(bare, indexed())).toEqual([CREATE, REBUILD, ...TRIGGERS])
    expect(plan(bare, indexed({ sync: false }))).toEqual([CREATE, REBUILD])
  })

  it("does not change between equal schemas, nor through a snapshot", () => {
    expect(plan(indexed(), indexed())).toEqual([])
    const snapshot = serializeSchema(indexed(), sqliteDialect())
    expect(plan(JSON.parse(stableJson(snapshot)), indexed())).toEqual([])
    expect(plan(JSON.parse(stableJson(snapshot)), indexed({ prefix: [2] }))).toHaveLength(3)
  })

  it("is made anew for another option, which loses nothing", () => {
    expect(plan(indexed(), indexed({ tokenize: "trigram" }))).toEqual([
      'DROP TABLE "search"',
      `CREATE VIRTUAL TABLE "search" USING fts5("title", content='posts', content_rowid='id', tokenize='trigram')`,
      REBUILD,
    ])
  })

  it("is indexed again when its triggers come back", () => {
    expect(plan(indexed({ sync: false }), indexed())).toEqual([REBUILD, ...TRIGGERS])
    expect(new Set(plan(indexed(), indexed({ sync: false })))).toEqual(new Set(DROPS))
  })

  it("goes with its triggers, when that is allowed", () => {
    expect(() => plan(indexed(), bare)).toThrow(DestructiveMigrationError)
    const steps = plan(indexed(), bare, { allowDestructive: true })
    expect(steps.at(-1)).toBe('DROP TABLE IF EXISTS "search"')
    expect(new Set(steps.slice(0, -1))).toEqual(new Set(DROPS))
  })

  it("follows a renamed column of the other table", () => {
    const next = defineSchema({
      tables: {
        posts: { id: integer().primaryKey(), headline: text(), body: text() },
        search: fts5("search", { headline: text() }, { content: "posts" }),
      },
    })
    const steps = plan(indexed(), next, { renames: { columns: { "posts.title": "headline" } } })
    expect(new Set(steps.slice(0, 3))).toEqual(new Set(DROPS))
    expect(steps.slice(3)).toEqual([
      'ALTER TABLE "posts" RENAME COLUMN "title" TO "headline"',
      'DROP TABLE "search"',
      `CREATE VIRTUAL TABLE "search" USING fts5("headline", content='posts', content_rowid='id')`,
      REBUILD,
      ...TRIGGERS,
    ])
  })

  it("gives way to a trigger of the same name in the schema", () => {
    const schema = indexed().triggers(({ createTrigger }) => [
      createTrigger("search_au")
        .on("posts")
        .after("UPDATE", "title")
        .body({ sqlite: sql`SELECT 1` })
        .build(),
    ])
    const triggers = plan({}, schema).filter((s) => s.startsWith("CREATE TRIGGER"))
    expect(triggers).toEqual([
      'CREATE TRIGGER "search_au" AFTER UPDATE OF "title" ON "posts" FOR EACH ROW',
      ...TRIGGERS.slice(0, 2),
    ])
  })
})

describe("an FTS5 table that holds its text", () => {
  it("is copied for a change, with its rowids", () => {
    const steps = plan(own({ a: text(), b: text() }), own({ a: text(), c: text() }), {
      renames: { columns: { "notes.b": "c" } },
    })
    expect(steps).toEqual([
      'CREATE VIRTUAL TABLE "__sumak_fts_notes" USING fts5("a", "c")',
      'INSERT INTO "__sumak_fts_notes" (rowid, "a", "c") SELECT rowid, "a", "b" FROM "notes"',
      'DROP TABLE "notes"',
      'CREATE VIRTUAL TABLE "notes" USING fts5("a", "c")',
      'INSERT INTO "notes" (rowid, "a", "c") SELECT rowid, "a", "c" FROM "__sumak_fts_notes"',
      'DROP TABLE "__sumak_fts_notes"',
    ])
  })

  it("loses a column only when that is allowed, and can keep it", () => {
    const [before, after] = [own({ a: text(), b: text() }), own({ a: text() })]
    expect(() => plan(before, after)).toThrow("DROP COLUMN notes.b")
    expect(plan(before, after, { allowDestructive: true })).toHaveLength(6)
    expect(plan(before, after, { allowDestructive: "ignore" })).toEqual([])
    const more = own({ a: text(), c: text() })
    expect(plan(before, more, { allowDestructive: "ignore" })[3]).toBe(
      'CREATE VIRTUAL TABLE "notes" USING fts5("a", "c", "b")',
    )
  })

  it("does not turn into another kind of table unseen", () => {
    const plain = defineSchema({ tables: { posts, notes: { a: text() } } })
    const index = defineSchema({
      tables: { posts, notes: fts5("notes", { title: text() }, { content: "posts" }) },
    })
    const holding = own({ title: text() })
    expect(() => plan(plain, holding)).toThrow(InvalidMigrationPlanError)
    expect(() => plan(holding, plain)).toThrow(InvalidMigrationPlanError)
    expect(() => plan(index, holding)).toThrow(InvalidMigrationPlanError)
    expect(() => plan(holding, index)).toThrow(DestructiveMigrationError)
    expect(plan(holding, index, { allowDestructive: true }).slice(0, 2)).toEqual([
      'DROP TABLE "notes"',
      `CREATE VIRTUAL TABLE "notes" USING fts5("title", content='posts', content_rowid='id')`,
    ])
  })
})

it("cannot be planned for another database", () => {
  const db = sumak({ dialect: pgDialect(), schema: bare })
  expect(() => planMigration(db, {}, indexed())).toThrow(UnsupportedDialectFeatureError)
})
