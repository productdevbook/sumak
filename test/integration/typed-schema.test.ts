import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, expectTypeOf, it } from "vitest"

import { arg, createFunction } from "../../src/builder/ddl/function.ts"
import { add } from "../../src/builder/eb.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { val } from "../../src/index.ts"
import { diffSchemas } from "../../src/migrate/diff.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../src/migrate/runner.ts"
import { schemaRoot } from "../../src/query/schema-root.ts"
import { sql } from "../../src/query/sql.ts"
import { boolean, integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite

beforeEach(async () => {
  pg = await sharedPglite()
})

const role = namedEnum("tsc_role", ["admin", "member"])

const schema = defineSchema({
  enums: [role],
  tables: {
    tsc_users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      role: role.column().notNull(),
      active: boolean().notNull(),
      email: text(),
    },
    tsc_posts: {
      id: serial().primaryKey(),
      userId: integer().notNull().references("tsc_users", "id").onDelete("CASCADE"),
      title: text().notNull(),
      price: integer().notNull(),
    },
  },
})
  .functions(() => ({
    priceWithTax: createFunction("tsc_price_with_tax")
      .args({ net: arg("integer") })
      .returns("integer")
      .languageSql()
      .body(({ net }) => add(net, val(1)))
      .build(),
    stamp: createFunction("tsc_stamp")
      .returns("trigger")
      .languagePlpgsql()
      .rawBody("BEGIN RETURN NEW; END")
      .build(),
  }))
  .views(({ db }) => ({
    activeUsers: db
      .selectFrom("tsc_users")
      .where(({ tsc_users }) => tsc_users.active.eq(true))
      .select("id", "name", "email"),
  }))
  .views(({ db }) => ({
    activeNames: db.selectFrom("activeUsers").select("name"),
  }))
  .rls({ tsc_posts: "enable" })
  .triggers(({ createTrigger }) => [
    createTrigger("tsc_posts_stamp")
      .on("tsc_posts")
      .before("UPDATE")
      .forEachRow()
      .executeFunction("stamp")
      .build(),
  ])
  .policies(({ createPolicy }) => [
    createPolicy("tsc_posts_all")
      .on("tsc_posts")
      .using(sql`true`)
      .build(),
  ])

function connect() {
  const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })
  const q = schemaRoot(schema, {
    dialect: pgDialect(),
    compile: (node) => db.compile(node),
    executor: db,
  })
  return { db, q }
}

describe("a typed schema against PostgreSQL", () => {
  it("migrates, then reads a view and calls a function with the types the schema gives", async () => {
    const { db, q } = connect()
    await applyMigration(db, {}, schema)
    await pg.exec(`
      INSERT INTO tsc_users (name, role, active, email) VALUES
        ('ann', 'admin', true, 'a@x'), ('bob', 'member', false, NULL), ('cy', 'member', true, NULL);
      INSERT INTO tsc_posts ("userId", title, price) VALUES (1, 'one', 10), (3, 'two', 20), (2, 'three', 30);
    `)

    const active = await q
      .selectFrom("activeUsers")
      .select("id", "name", "email")
      .orderBy("id")
      .many()
    expectTypeOf(active).toEqualTypeOf<{ id: number; name: string; email: string | null }[]>()
    expect(active).toEqual([
      { id: 1, name: "ann", email: "a@x" },
      { id: 3, name: "cy", email: null },
    ])

    const names = await q.selectFrom("activeNames").selectAll().many()
    expectTypeOf(names).toEqualTypeOf<{ name: string }[]>()
    expect(names.map((r) => r.name).sort()).toEqual(["ann", "cy"])

    const gross = await q
      .selectFrom("tsc_posts")
      .innerJoin("activeUsers", ({ tsc_posts, activeUsers }) => activeUsers.id.eq(tsc_posts.userId))
      .select(({ tsc_posts, activeUsers }) => ({
        who: activeUsers.name,
        gross: q.fn.priceWithTax({ net: tsc_posts.price }),
      }))
      .orderBy("gross")
      .many()
    expectTypeOf(gross).toEqualTypeOf<{ who: string; gross: number }[]>()
    expect(gross).toEqual([
      { who: "ann", gross: 11 },
      { who: "cy", gross: 21 },
    ])

    const bound = await q
      .selectFrom("tsc_users")
      .select(() => ({ n: q.fn.priceWithTax({ net: 41 }) }))
      .first()
    expect(bound).toEqual({ n: 42 })
  })

  it("plans no changes once applied, and the live database matches the schema", async () => {
    const { db } = connect()
    await applyMigration(db, {}, schema)
    expect(planMigration(db, schema, schema).nodes).toEqual([])
    const live = await readLiveSchema(db, schema)
    expect(live.removals).toEqual([])
    expect(diffSchemas(live.before, schema)).toEqual([])
  })

  it("changing a view's query is a migration of that view alone", async () => {
    const { db } = connect()
    await applyMigration(db, {}, schema)
    const next = defineSchema({ enums: [role], tables: schema.tables })
      .functions(() => ({}))
      .views(({ db: root }) => ({
        activeUsers: root.selectFrom("tsc_users").select("id", "name"),
      }))
    const nodes = planMigration(db, schema, next).nodes
    expect(nodes.some((n) => n.type === "create_view" || n.type === "drop_view")).toBe(true)
    expect(nodes.some((n) => n.type === "create_table" || n.type === "drop_table")).toBe(false)
  })
})
