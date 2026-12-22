import { createRequire } from "node:module"

import { beforeEach, describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { generateSchemaCode, introspect } from "../../src/introspect/index.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { createMigrator } from "../../src/migrate/migrator.ts"
import { applyMigration, planMigration } from "../../src/migrate/runner.ts"
import type { MigrationOptions } from "../../src/migrate/runner.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { AnySchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { testDb } from "../../src/testing.ts"
import { loadGenerated } from "../helpers/generated-module.ts"

type Database = BetterSqlite3Database & { exec(sql: string): void }
const Database = createRequire(import.meta.url)("better-sqlite3") as new (path: string) => Database

interface Variant {
  step?: number
  checked?: boolean
  triggers?: boolean
  title?: string
}

const schemaOf = ({ step = 1, checked, triggers = true, title = "title" }: Variant = {}) => {
  const schema = defineSchema({
    tables: {
      users: { id: integer().primaryKey(), posts: integer().notNull().defaultTo(0) },
      posts: {
        id: integer().primaryKey(),
        user_id: checked
          ? integer()
              .notNull()
              .check(sql`user_id > 0`)
          : integer().notNull(),
        [title as "title"]: text(),
      },
    },
  })
  if (!triggers) return schema.triggers(() => [])
  return schema.triggers(({ createTrigger }) => [
    createTrigger("posts_added")
      .on("posts")
      .after("INSERT")
      .body({
        sqlite: sql`UPDATE users SET posts = posts + ${sql.lit(step)} WHERE id = NEW.user_id`,
      })
      .build(),
    createTrigger("posts_moved")
      .on("posts")
      .after("UPDATE", "user_id")
      .when(sql<boolean>`NEW.user_id <> OLD.user_id`)
      .body({
        sqlite: [
          sql`UPDATE users SET posts = posts - 1 WHERE id = OLD.user_id`,
          sql`UPDATE users SET posts = CASE WHEN posts < 0 THEN 1 ELSE posts + 1 END WHERE id = NEW.user_id -- moved`,
        ],
      })
      .build(),
  ])
}

let raw: Database
beforeEach(() => {
  raw = new Database(":memory:")
})

const dbOf = (schema: AnySchema) =>
  sumak({ dialect: sqliteDialect(), driver: betterSqlite3Driver(raw), schema })

const rows = (text: string) => betterSqlite3Driver(raw).query(text, [])

const triggerNames = async () =>
  (await rows("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")).map(
    (r) => r.name,
  )

const live = async (schema: AnySchema, options: MigrationOptions = {}) => {
  const db = dbOf(schema)
  const found = await readLiveSchema(db, schema, { renames: options.renames })
  const plan = planMigration(db, found.before, schema, options)
  return { db, found, sql: plan.steps.map((s) => s.sql) }
}

const push = async (schema: AnySchema, options: MigrationOptions = {}) => {
  const { db, found } = await live(schema, options)
  await applyMigration(db, found.before, schema, options)
}

describe("triggers of a schema on SQLite", () => {
  it("run, and a second look finds no difference", async () => {
    const schema = schemaOf()
    const db = await testDb(schema, raw)
    await db
      .insertInto("users")
      .values([{ id: 1 }, { id: 2 }])
      .exec()
    await db.insertInto("posts").values({ id: 1, user_id: 1 }).exec()
    await db.update("posts").set({ user_id: 2 }).allRows().exec()
    await db.update("posts").set({ title: "x" }).allRows().exec()
    const users = await db.selectFrom("users").select("id", "posts").orderBy("id").many()
    expect(users).toEqual([
      { id: 1, posts: 0 },
      { id: 2, posts: 1 },
    ])
    const { found, sql: steps } = await live(schema)
    expect(steps).toEqual([])
    expect(found.removals).toEqual([])
    expect(found.warnings).toEqual([])
  })

  it("replace a changed one alone", async () => {
    await push(schemaOf())
    const next = schemaOf({ step: 2 })
    expect((await live(next)).sql).toEqual([
      'DROP TRIGGER IF EXISTS "posts_added"',
      'CREATE TRIGGER "posts_added" AFTER INSERT ON "posts" FOR EACH ROW\nBEGIN\nUPDATE users SET posts = posts + 2 WHERE id = NEW.user_id;\nEND',
    ])
    await push(next)
    raw.exec("INSERT INTO users (id) VALUES (1); INSERT INTO posts (id, user_id) VALUES (1, 1)")
    expect(await rows("SELECT posts FROM users")).toEqual([{ posts: 2 }])
    expect((await live(next)).sql).toEqual([])
  })

  it("list a trigger the schema lacks as a removal, when it manages triggers", async () => {
    await push(schemaOf())
    const { found, sql: steps } = await live(schemaOf({ triggers: false }))
    expect(found.removals).toEqual(["trigger posts_added on posts", "trigger posts_moved on posts"])
    expect(steps).toEqual([
      'DROP TRIGGER IF EXISTS "posts_added"',
      'DROP TRIGGER IF EXISTS "posts_moved"',
    ])
    const tablesOnly = defineSchema({ tables: schemaOf().tables })
    expect((await live(tablesOnly)).sql).toEqual([])
    expect((await live(tablesOnly)).found.removals).toEqual([])
  })

  it("survive a rebuild of their table, and change with it", async () => {
    await push(schemaOf())
    raw.exec("INSERT INTO users (id) VALUES (1); INSERT INTO posts (id, user_id) VALUES (1, 1)")
    await push(schemaOf({ checked: true }))
    expect(await triggerNames()).toEqual(["posts_added", "posts_moved"])
    expect((await live(schemaOf({ checked: true }))).sql).toEqual([])
    await push(schemaOf({ step: 3 }))
    expect((await live(schemaOf({ step: 3 }))).sql).toEqual([])
    raw.exec("INSERT INTO posts (id, user_id) VALUES (2, 1)")
    expect(await rows("SELECT posts FROM users")).toEqual([{ posts: 4 }])
  })

  it("stay when a column they do not name is renamed", async () => {
    await push(schemaOf())
    const renames = { columns: { "posts.title": "headline" } }
    const next = schemaOf({ title: "headline" })
    expect((await live(next, { renames })).sql.join()).not.toContain("TRIGGER")
    await push(next, { renames })
    expect((await live(next)).sql).toEqual([])
    expect(await triggerNames()).toEqual(["posts_added", "posts_moved"])
  })
})

describe("introspected triggers of SQLite", () => {
  it("come back as the same database", async () => {
    raw.exec(`
      CREATE TABLE a (id integer PRIMARY KEY, "odd name" text);
      CREATE TABLE b (n integer);
      CREATE TRIGGER a_del DELETE ON A BEGIN INSERT INTO b VALUES (OLD.id); END;
      CREATE TRIGGER "a upd" AFTER UPDATE OF "odd name", id ON a WHEN NEW.id > 1 AND 'x;\`${"$"}{y}' <> '' BEGIN
        INSERT INTO b VALUES (CASE WHEN NEW.id > 5 THEN 5 ELSE NEW.id END); -- one
        DELETE FROM b WHERE n < 0;
      END;
    `)
    const driver = betterSqlite3Driver(raw)
    const code = generateSchemaCode(await introspect(driver, "sqlite"))
    const { schema } = await loadGenerated(code)
    expect((await live(schema)).sql).toEqual([])

    raw = new Database(":memory:")
    await push(schema)
    expect(generateSchemaCode(await introspect(betterSqlite3Driver(raw), "sqlite"))).toBe(code)
    raw.exec("INSERT INTO a (id) VALUES (7); UPDATE a SET id = 9; DELETE FROM a")
    expect(await rows("SELECT n FROM b")).toEqual([{ n: 5 }, { n: 9 }])
  })
})

describe("a trigger in a migration file of SQLite", () => {
  it("needs no marker", async () => {
    const trigger =
      "CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE b SET n = n + 1; DELETE FROM b WHERE n > 1; END;"
    const migrator = createMigrator(dbOf(defineSchema({ tables: {} })), {
      files: [
        {
          name: "20261218143000_a.sql",
          sql: `CREATE TABLE a (n int);\nCREATE TABLE b (n int);\n${trigger}\nINSERT INTO b VALUES (0);\n`,
        },
      ],
    })
    await migrator.up()
    raw.exec("INSERT INTO a VALUES (1)")
    expect(await rows("SELECT n FROM b")).toEqual([{ n: 1 }])
  })
})
