import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../src/migrate/runner.ts"
import { integer, serial, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite

beforeEach(async () => {
  pg = await sharedPglite()
})

const base = {
  cc_users: { id: serial().primaryKey(), email: varchar(50) },
  cc_posts: { id: serial().primaryKey(), authorId: integer(), age: integer() },
}
const constrained = {
  cc_users: { id: serial().primaryKey(), email: varchar(50).unique() },
  cc_posts: {
    id: serial().primaryKey(),
    authorId: integer().references("cc_users", "id").onDelete("CASCADE"),
    age: integer().check("age >= 0"),
  },
}

const connect = (tables: Record<string, any>) =>
  sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema: defineSchema({ tables }) })

const rejects = async (sql: string): Promise<boolean> => {
  try {
    await pg.exec(sql)
    return false
  } catch {
    return true
  }
}

const constraintNames = async (): Promise<string[]> =>
  (
    await pg.query<{ conname: string }>(
      "SELECT conname FROM pg_constraint WHERE conrelid::regclass::text LIKE 'cc_%' AND contype IN ('u', 'f', 'c') ORDER BY conname",
    )
  ).rows.map((r) => r.conname)

describe("column-level constraints on existing columns — postgres", () => {
  it("adds and enforces unique, references and check", async () => {
    const db = connect(constrained)
    await applyMigration(db, {}, base)
    await pg.exec("INSERT INTO cc_users (email) VALUES ('a@x.io')")
    expect(await rejects("INSERT INTO cc_users (email) VALUES ('a@x.io')")).toBe(false)
    await pg.exec("DELETE FROM cc_users WHERE id > 1")

    await applyMigration(db, base, constrained)
    expect(await constraintNames()).toEqual([
      "cc_posts_age_check",
      "cc_posts_authorId_fkey",
      "cc_users_email_key",
    ])
    expect(await rejects("INSERT INTO cc_users (email) VALUES ('a@x.io')")).toBe(true)
    expect(await rejects('INSERT INTO cc_posts ("authorId") VALUES (999)')).toBe(true)
    expect(await rejects('INSERT INTO cc_posts ("authorId", age) VALUES (1, -1)')).toBe(true)
    expect(await rejects('INSERT INTO cc_posts ("authorId", age) VALUES (1, 1)')).toBe(false)
  })

  it("drops them again by the names the first create gave them", async () => {
    const db = connect(constrained)
    await applyMigration(db, {}, constrained)
    expect(await constraintNames()).toEqual([
      "cc_posts_age_check",
      "cc_posts_authorId_fkey",
      "cc_users_email_key",
    ])
    await applyMigration(db, constrained, base, { allowDestructive: true })
    expect(await constraintNames()).toEqual([])
    expect(await rejects('INSERT INTO cc_posts ("authorId") VALUES (999)')).toBe(false)
  })

  it("drops the constraints of a dropped column with the column", async () => {
    const db = connect(constrained)
    await applyMigration(db, {}, constrained)
    const after = {
      cc_users: { id: serial().primaryKey() },
      cc_posts: { id: serial().primaryKey() },
    }
    await applyMigration(db, constrained, after, { allowDestructive: true })
    expect(await constraintNames()).toEqual([])
  })

  it("plans no changes after the live schema was migrated", async () => {
    const db = connect(constrained)
    const schema = defineSchema({ tables: constrained })
    await applyMigration(db, {}, base)

    const live = await readLiveSchema(db, schema)
    expect(live.warnings).toEqual([])
    const plan = planMigration(db, live.before, schema)
    expect(plan.steps.map((s) => s.sql)).toEqual([
      'ALTER TABLE "cc_users" ADD CONSTRAINT "cc_users_email_key" UNIQUE ("email")',
      'ALTER TABLE "cc_posts" ADD CONSTRAINT "cc_posts_age_check" CHECK (age >= 0)',
      'ALTER TABLE "cc_posts" ADD CONSTRAINT "cc_posts_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "cc_users" ("id") ON DELETE CASCADE',
    ])

    await applyMigration(db, live.before, schema)
    const again = await readLiveSchema(db, schema)
    expect(again.warnings).toEqual([])
    expect(again.removals).toEqual([])
    expect(planMigration(db, again.before, schema).steps).toEqual([])
  })

  it("plans the removal of a constraint the live database has and the schema no longer declares", async () => {
    const db = connect(base)
    await applyMigration(db, {}, constrained)
    const schema = defineSchema({ tables: base })
    const live = await readLiveSchema(db, schema)
    expect([...live.removals].sort()).toEqual([
      "constraint cc_posts_age_check on cc_posts",
      "constraint cc_posts_authorId_fkey on cc_posts",
      "constraint cc_users_email_key on cc_users",
    ])
    await applyMigration(db, live.before, schema, { allowDestructive: true })
    expect(await constraintNames()).toEqual([])
  })

  it("treats a table-level foreign key as the column-level one", async () => {
    const db = connect(constrained)
    await applyMigration(db, {}, constrained)
    await pg.exec(
      'ALTER TABLE cc_posts DROP CONSTRAINT "cc_posts_authorId_fkey"; ALTER TABLE cc_posts ADD CONSTRAINT hand_fk FOREIGN KEY ("authorId") REFERENCES cc_users (id) ON DELETE CASCADE',
    )
    const schema = defineSchema({ tables: constrained })
    const live = await readLiveSchema(db, schema)
    expect(planMigration(db, live.before, schema).steps).toEqual([])
  })

  it("drops a constraint the live database named differently, by the live name", async () => {
    const db = connect(constrained)
    await applyMigration(db, {}, constrained)
    await pg.exec(
      'ALTER TABLE cc_posts DROP CONSTRAINT "cc_posts_authorId_fkey"; ALTER TABLE cc_posts ADD CONSTRAINT hand_fk FOREIGN KEY ("authorId") REFERENCES cc_users (id) ON DELETE CASCADE',
    )
    const without = defineSchema({
      tables: { ...constrained, cc_posts: { ...constrained.cc_posts, authorId: integer() } },
    })
    const live = await readLiveSchema(db, without)
    expect(
      planMigration(db, live.before, without, { allowDestructive: true }).steps.map((s) => s.sql),
    ).toEqual(['ALTER TABLE "cc_posts" DROP CONSTRAINT "hand_fk"'])
  })
})
