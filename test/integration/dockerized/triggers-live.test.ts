import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import type { Dialect } from "../../../src/dialect/types.ts"
import { versionAtLeast } from "../../../src/dialect/version.ts"
import { generateSchemaCode, introspect } from "../../../src/introspect/index.ts"
import { readLiveSchema } from "../../../src/migrate/live.ts"
import { createMigrator } from "../../../src/migrate/migrator.ts"
import { applyMigration, planMigration } from "../../../src/migrate/runner.ts"
import type { MigrationOptions } from "../../../src/migrate/runner.ts"
import { sql } from "../../../src/query/sql.ts"
import { integer, varchar } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import type { AnySchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"
import { loadGenerated } from "../../helpers/generated-module.ts"
import {
  liveMariadbDialect,
  liveMssqlDialect,
  liveMysqlDialect,
} from "../../helpers/live-server.ts"
import { enabled, enginesOf, openEngine } from "./engines.ts"
import type { LiveEngine } from "./engines.ts"

const DATABASE = "sumak_triggers"
const DIALECTS: Record<string, () => Dialect> = {
  mysql: liveMysqlDialect,
  mariadb: liveMariadbDialect,
  mssql: liveMssqlDialect,
}

const tables = {
  users: { id: integer().primaryKey(), posts: integer().notNull().defaultTo(0) },
  posts: { id: integer().primaryKey(), user_id: integer().notNull(), title: varchar(40) },
}

const schemaOf = (step = 1) =>
  defineSchema({ tables }).triggers(({ createTrigger }) => [
    createTrigger("posts_added")
      .on("posts")
      .after("INSERT")
      .body({
        mysql: sql`UPDATE users SET posts = posts + ${sql.lit(step)} WHERE id = NEW.user_id`,
        mssql: sql`UPDATE users SET posts = posts + ${sql.lit(step)} WHERE id IN (SELECT user_id FROM inserted)`,
      })
      .build(),
    createTrigger("posts_deleted")
      .on("posts")
      .after("DELETE")
      .body({
        mysql: [
          sql`IF OLD.title = 'keep;' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'kept'; END IF -- checked`,
          sql`UPDATE users SET posts = CASE WHEN posts > 0 THEN posts - 1 ELSE 0 END WHERE id = OLD.user_id`,
        ],
        mssql: [
          sql`SET NOCOUNT ON`,
          sql`IF EXISTS (SELECT 1 FROM deleted WHERE title = 'keep;') BEGIN THROW 50001, 'kept', 1; END -- checked`,
          sql`UPDATE users SET posts = CASE WHEN posts > 0 THEN posts - 1 ELSE 0 END WHERE id IN (SELECT user_id FROM deleted)`,
        ],
      })
      .build(),
  ])

for (const name of enginesOf("mysql", "mariadb", "mssql")) {
  describe.skipIf(!enabled)(`triggers on ${name}`, () => {
    const key = name === "mssql" ? "mssql" : "mysql"
    const dialect = DIALECTS[name]!()
    let engine: LiveEngine

    beforeAll(async () => {
      engine = await openEngine(name, DATABASE)
    })
    afterAll(async () => {
      await engine?.close()
    })
    beforeEach(async () => {
      for (const table of ["posts", "users", "sumak_migrations"]) {
        await engine.admin(`DROP TABLE IF EXISTS ${table}`)
      }
    })

    const dbOf = (schema: AnySchema) => sumak({ dialect, driver: engine.driver, schema })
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
    const counts = async () =>
      (await engine.admin("SELECT posts AS n FROM users ORDER BY id")).map((r) => Number(r.n))

    it("run, and a second look finds no difference", async () => {
      await push(schemaOf())
      await engine.admin("INSERT INTO users (id) VALUES (1)")
      await engine.admin("INSERT INTO posts (id, user_id, title) VALUES (1, 1, 'a')")
      await engine.admin("INSERT INTO posts (id, user_id, title) VALUES (2, 1, 'keep;')")
      expect(await counts()).toEqual([2])
      await engine.admin("DELETE FROM posts WHERE id = 1")
      expect(await counts()).toEqual([1])
      await expect(engine.admin("DELETE FROM posts WHERE id = 2")).rejects.toThrow(/kept|trigger/)

      const { found, sql: steps } = await live(schemaOf())
      expect(steps).toEqual([])
      expect(found.removals).toEqual([])
      expect(found.warnings).toEqual([])
    })

    it("replaces a changed one, drops a removed one and leaves the rest", async () => {
      await push(schemaOf())
      const steps = (await live(schemaOf(2))).sql
      expect(steps).toHaveLength(2)
      expect(steps[0]).toContain("DROP TRIGGER IF EXISTS")
      expect(steps[1]).toContain("posts + 2")
      await push(schemaOf(2))
      expect((await live(schemaOf(2))).sql).toEqual([])

      const none = defineSchema({ tables }).triggers(() => [])
      const { found } = await live(none)
      expect(found.removals).toEqual([
        "trigger posts_added on posts",
        "trigger posts_deleted on posts",
      ])
      expect((await live(defineSchema({ tables }))).sql).toEqual([])
      await push(none)
      expect((await live(none)).sql).toEqual([])
    })

    it("keeps its trigger when the table is renamed", async () => {
      await push(schemaOf())
      const { posts, users } = tables
      const next = defineSchema({ tables: { users, articles: posts } }).triggers(() =>
        schemaOf().objects.triggers.map((t) => ({ ...t, table: "articles" })),
      )
      const renames = { tables: { posts: "articles" } }
      try {
        expect((await live(next, { renames })).sql).toHaveLength(1)
        await push(next, { renames })
        expect((await live(next)).sql).toEqual([])
      } finally {
        await engine.admin("DROP TABLE IF EXISTS articles")
      }
    })

    it("is read into a schema that plans no step and rebuilds the same", async () => {
      await push(schemaOf())
      const read = async () => generateSchemaCode(await introspect(engine.driver, key))
      const code = await read()
      const { schema } = await loadGenerated(code)
      expect((await live(schema)).sql).toEqual([])
      await engine.admin("DROP TABLE posts")
      await engine.admin("DROP TABLE users")
      await push(schema)
      expect(await read()).toBe(code)
    })

    it("needs no marker in a migration file", async () => {
      const body =
        name === "mssql"
          ? "CREATE TRIGGER t ON users AFTER INSERT AS BEGIN SET NOCOUNT ON; UPDATE users SET posts = 7; END"
          : "CREATE TRIGGER t BEFORE INSERT ON users FOR EACH ROW BEGIN SET @a = 7; SET NEW.posts = @a; END"
      const between = name === "mssql" ? "\nGO\n" : ";\n"
      const text = [
        "CREATE TABLE users (id int NOT NULL PRIMARY KEY, posts int)",
        body,
        "INSERT INTO users (id) VALUES (1);\nINSERT INTO users (id) VALUES (2)",
      ].join(between)
      const files = [{ name: "20261218143000_a.sql", sql: `${text};\n` }]
      await createMigrator(dbOf(defineSchema({ tables: {} })), { files }).up()
      expect(await counts()).toEqual([7, 7])
    })

    it.runIf(name === "mssql" || name === "mariadb")("takes OR REPLACE and lists", async () => {
      const lists = name === "mssql" || versionAtLeast(dialect.version, "12.0")
      const make = (n: number) =>
        defineSchema({ tables }).triggers(({ createTrigger }) => {
          const t = createTrigger("posts_any")
            .on("posts")
            .after("INSERT")
            .orReplace()
            .body({
              mysql: sql`UPDATE users SET posts = posts + ${sql.lit(n)}`,
              mssql: sql`UPDATE users SET posts = posts + ${sql.lit(n)}`,
            })
          return [(lists ? t.withEvents(["INSERT", "UPDATE"]) : t).build()]
        })
      await push(make(1))
      expect((await live(make(1))).sql).toEqual([])
      await push(make(3))
      await engine.admin("INSERT INTO users (id) VALUES (1)")
      await engine.admin("INSERT INTO posts (id, user_id) VALUES (1, 1)")
      await engine.admin("UPDATE posts SET title = 'x'")
      expect(await counts()).toEqual([lists ? 6 : 3])
    })
  })
}
