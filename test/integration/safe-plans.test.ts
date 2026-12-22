import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver } from "../../src/driver/types.ts"
import { MigrationWouldFailError } from "../../src/migrate/data-checks.ts"
import { lintPlan } from "../../src/migrate/lint.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { applyMigration, planMigration, runPlan } from "../../src/migrate/runner.ts"
import type { MigrationOptions } from "../../src/migrate/runner.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteStatements } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tables = Record<string, any>

let pg: PGlite
let executed: string[]

beforeEach(async () => {
  pg = await sharedPglite()
  executed = []
})

const recording = (): Driver => {
  const inner = pgliteStatements(pg)
  return {
    ...inner,
    execute(text, params, options) {
      executed.push(text)
      return inner.execute(text, params, options)
    },
  }
}

const connect = (tables: Tables) =>
  sumak({ dialect: pgDialect(), schema: defineSchema({ tables }), driver: recording() })

const livePlan = async (tables: Tables, opts: MigrationOptions = {}) => {
  const db = connect(tables)
  const live = await readLiveSchema(db, tables)
  const plan = planMigration(db, live.before, tables, opts)
  return { live, plan, steps: plan.steps.map((s) => s.sql) }
}

const push = async (tables: Tables, opts: MigrationOptions = {}) => {
  const { plan } = await livePlan(tables, opts)
  executed = []
  return runPlan(connect(tables), plan, opts)
}

const rows = async (query: string) => (await pg.query(query)).rows

const constraints = () =>
  rows(
    "SELECT conname, convalidated FROM pg_constraint WHERE contype IN ('c', 'f') AND connamespace = 'public'::regnamespace ORDER BY conname",
  )

const id = integer().primaryKey()

describe("rows that do not allow the plan", () => {
  const refused = async (tables: Tables, opts: MigrationOptions = {}) => {
    const error = await push(tables, opts).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MigrationWouldFailError)
    expect(executed).toEqual([])
    return error as MigrationWouldFailError
  }

  beforeEach(async () => {
    await pg.exec(`
      CREATE TABLE users (id integer PRIMARY KEY NOT NULL, email text, name text);
      INSERT INTO users VALUES (1, NULL, 'a'), (2, NULL, 'secret'), (3, 'x@y.z', 'secret');
    `)
  })

  it("SET NOT NULL throws with the number of NULLs before any statement", async () => {
    for (const opts of [{}, { safe: true }]) {
      const error = await refused(
        { users: { id, email: text().notNull(), name: text(), extra: text() } },
        opts,
      )
      expect(error).toMatchObject({
        code: "SUMAK_MIGRATE_WOULD_FAIL",
        reason: "null",
        table: "users",
        columns: ["email"],
        count: 2,
      })
      expect(error.message).toBe(
        "cannot make users.email NOT NULL: 2 rows have a NULL in it. Nothing was changed; fill them first.",
      )
    }
  })

  it("a unique constraint throws with the number of repeated values, and names none", async () => {
    const error = await refused({ users: { id, email: text(), name: text().unique() } })
    expect(error).toMatchObject({ reason: "duplicate", columns: ["name"], count: 1 })
    expect(error.message).toBe(
      "cannot add a unique key on users.name: 1 value occurs in more than one row. Nothing was changed; remove the duplicates first.",
    )
    expect(error.message).not.toContain("secret")
  })

  it("counts NULLs as equal only for NULLS NOT DISTINCT", async () => {
    await push({ users: { id, email: text().unique(), name: text() } })
    await pg.exec("ALTER TABLE users DROP CONSTRAINT users_email_key")
    const error = await refused({
      users: { id, email: text().unique({ nullsNotDistinct: true }), name: text() },
    })
    expect(error.count).toBe(1)
  })

  it("checks a unique index, its expression and its WHERE", async () => {
    const withIndex = (index: object) => ({
      users: defineTable("users", { id, email: text(), name: text() }, {
        indexes: [{ name: "users_name_idx", unique: true, ...index }],
      } as never),
    })
    expect((await refused(withIndex({ columns: ["name"] }))).count).toBe(1)
    await pg.exec("UPDATE users SET name = 'SECRET' WHERE id = 2")
    expect(
      (await refused(withIndex({ columns: [{ expression: sql`lower(name)` }] }))).columns,
    ).toEqual(["(expression)"])
    await push(withIndex({ columns: ["name"] }))
    await pg.exec("DROP INDEX users_name_idx; UPDATE users SET name = 'secret'")
    await push(withIndex({ columns: ["name"], where: "id > 2" }))
  })

  it("applies a partial unique index whose WHERE needs the search_path or a new enum value", async () => {
    await pg.exec(`
      CREATE SCHEMA app;
      CREATE TYPE app.kind AS ENUM ('a');
      CREATE TABLE app.t (id integer PRIMARY KEY NOT NULL, k app.kind);
      INSERT INTO app.t VALUES (1, 'a');
    `)
    const make = (values: [string, ...string[]], where?: string) => {
      const kind = namedEnum("kind", values)
      return defineSchema({
        tables: {
          t: defineTable(
            "t",
            { id, k: kind.column() },
            {
              indexes:
                where === undefined ? [] : [{ name: "t_ix", columns: ["k"], unique: true, where }],
            },
          ),
        },
        enums: [kind],
      })
    }
    const opts = { searchPath: "app" }
    const db = connect({})
    const one = make(["a"], "k = 'a'::kind")
    expect((await applyMigration(db, make(["a"]), one, opts)).applied).toBe(1)
    await pg.exec("DROP INDEX app.t_ix")
    const two = make(["a", "b"], "k = 'b'")
    expect((await applyMigration(db, make(["a"]), two, opts)).applied).toBe(2)
  })

  it("reads the old name of a renamed column", async () => {
    const error = await refused(
      { users: { id, mail: text().notNull(), name: text() } },
      { renames: { columns: { "users.email": "mail" } } },
    )
    expect(error).toMatchObject({ columns: ["mail"], count: 2 })
  })

  it("does not read a column the plan adds and fills", async () => {
    await push(
      { users: { id, email: text(), name: text(), extra: text().notNull() } },
      { backfill: { "users.extra": sql`'x'` } },
    )
    expect(await rows("SELECT DISTINCT extra FROM users")).toEqual([{ extra: "x" }])
  })
})

describe("safe: true", () => {
  const before = { users: { id }, posts: { id, user_id: integer(), title: text() } }
  const after = {
    users: { id },
    posts: defineTable(
      "posts",
      { id, user_id: integer().references("users", "id"), title: text().notNull() },
      { constraints: { checks: [{ name: "posts_id_min", expression: "id > 0" }] } },
    ),
  }
  const validated = [
    { conname: "posts_id_min", convalidated: true },
    { conname: "posts_user_id_fkey", convalidated: true },
  ]

  beforeEach(async () => {
    await applyMigration(connect(before), {}, before)
    await pg.exec("INSERT INTO users VALUES (1); INSERT INTO posts VALUES (1, 1, 'a')")
  })

  it("ends in the same database as the plain form, with every constraint validated", async () => {
    const { applied } = await push(after, { safe: true })
    expect(applied).toBe(executed.filter((s) => s.startsWith("ALTER TABLE")).length)
    expect(executed.filter((s) => s.includes("VALIDATE CONSTRAINT"))).toHaveLength(3)
    expect(executed.filter((s) => s === "BEGIN").length).toBeGreaterThan(3)
    expect(await constraints()).toEqual(validated)
    expect(
      await rows(
        "SELECT is_nullable FROM information_schema.columns WHERE table_name = 'posts' AND column_name = 'title'",
      ),
    ).toEqual([{ is_nullable: "NO" }])
    expect((await livePlan(after)).steps).toEqual([])
    expect((await livePlan(after, { safe: true })).steps).toEqual([])
  })

  it("keeps an unvalidated key when the rows break it, and the next run only validates", async () => {
    await pg.exec("INSERT INTO posts VALUES (2, 77, 'b')")
    await expect(push(after, { safe: true })).rejects.toThrow()
    expect(await constraints()).toContainEqual({
      conname: "posts_user_id_fkey",
      convalidated: false,
    })

    await pg.exec("DELETE FROM posts WHERE id = 2")
    const { live, plan, steps } = await livePlan(after, { safe: true })
    expect(live.removals).toEqual([])
    expect(steps.filter((s) => s.includes("ADD CONSTRAINT"))).toEqual([])
    expect(steps).toContain('ALTER TABLE "posts" VALIDATE CONSTRAINT "posts_user_id_fkey"')
    expect(plan.hasDestructiveSteps).toBe(false)
    await push(after, { safe: true })
    expect(await constraints()).toEqual(validated)
    expect((await livePlan(after)).steps).toEqual([])
  })

  it("a run without it finishes or removes the helper check that was left", async () => {
    await pg.exec(
      'ALTER TABLE posts ADD CONSTRAINT posts_title_not_null CHECK ("title" IS NOT NULL) NOT VALID',
    )
    const done = await livePlan(before)
    expect(done.live.removals).toEqual([])
    expect(done.steps).toEqual(['ALTER TABLE "posts" DROP CONSTRAINT "posts_title_not_null"'])
    await push(after)
    expect(await constraints()).toEqual(validated)
  })

  it("a valid check on a column that stays nullable is a removal the user has to allow", async () => {
    await pg.exec("ALTER TABLE posts ADD CONSTRAINT posts_title_not_null CHECK (title IS NOT NULL)")
    const { live, plan } = await livePlan(before, { allowDestructive: true })
    expect(live.removals).toEqual(["constraint posts_title_not_null on posts"])
    expect(plan.hasDestructiveSteps).toBe(true)
    expect((await livePlan(after)).live.removals).toEqual([])
  })

  it("adds one check without a name after another", async () => {
    const withChecks = (...expressions: string[]) => ({
      ...before,
      posts: defineTable("posts", before.posts, {
        constraints: { checks: expressions.map((expression) => ({ expression })) },
      }),
    })
    await push(withChecks("id > 0"), { safe: true })
    await push(withChecks("id > 0", "id < 100"), { safe: true })
    expect(await constraints()).toEqual([
      { conname: "posts_check", convalidated: true },
      { conname: "posts_check1", convalidated: true },
    ])
  })

  it("a foreign key on a partitioned table stays plain, a check does not", async () => {
    await pg.exec(
      "CREATE TABLE events (id integer NOT NULL, user_id integer) PARTITION BY RANGE (id)",
    )
    const tables = {
      ...before,
      events: defineTable(
        "events",
        { id: integer().notNull(), user_id: integer().references("users", "id") },
        {
          constraints: { checks: [{ name: "events_id_min", expression: "id > 0" }] },
          indexes: [{ name: "events_user_idx", columns: ["user_id"], concurrently: true }],
        },
      ),
    }
    const opts = { safe: true, concurrentIndexes: true }
    const { plan, steps } = await livePlan(tables, opts)
    expect(steps).toEqual([
      'ALTER TABLE "events" ADD CONSTRAINT "events_id_min" CHECK (id > 0) NOT VALID',
      'CREATE INDEX "events_user_idx" ON "events" ("user_id")',
      'ALTER TABLE "events" ADD CONSTRAINT "events_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id")',
      'ALTER TABLE "events" VALIDATE CONSTRAINT "events_id_min"',
    ])
    expect(plan.modes).toEqual(["shared", "shared", "shared", "own"])
    expect(lintPlan(plan, { dialect: "pg" }).map((f) => f.code)).toEqual([
      "index-not-concurrent",
      "fk-not-valid",
    ])
    await push(tables, opts)
    expect((await livePlan(tables, opts)).steps).toEqual([])
  })
})

describe("an INVALID index", () => {
  const make = (indexed: boolean) => ({
    users: defineTable(
      "users",
      { id, email: text() },
      { indexes: indexed ? [{ name: "ix", columns: ["email"] }] : [] },
    ),
  })
  const invalidate = () =>
    pg.exec("UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'ix'::regclass")

  beforeEach(async () => {
    await applyMigration(connect({}), {}, make(true))
  })

  it("is dropped and built again, with a warning", async () => {
    expect((await livePlan(make(true))).steps).toEqual([])
    await invalidate()
    const { live, plan, steps } = await livePlan(make(true))
    expect(live.warnings).toEqual(['index "ix" is INVALID'])
    expect(live.removals).toEqual([])
    expect(steps).toEqual([
      'DROP INDEX CONCURRENTLY IF EXISTS "ix"',
      'CREATE INDEX CONCURRENTLY "ix" ON "users" ("email")',
    ])
    expect(plan.modes).toEqual(["none", "none"])
    expect(plan.hasDestructiveSteps).toBe(false)
  })

  it("is an ordinary removal when the schema does not have it", async () => {
    await invalidate()
    const { live } = await livePlan(make(false), { allowDestructive: true })
    expect(live.removals).toEqual(["index ix"])
  })
})
