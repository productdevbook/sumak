import { describe, expect, it } from "vitest"

import type { DDLNode } from "../../src/ast/ddl-nodes.ts"
import { createView } from "../../src/builder/ddl/create-view.ts"
import { compileDDL } from "../../src/ddl.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { DestructiveMigrationError, diffSchemas } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { EnumMigrationError } from "../../src/migrate/schema-objects.ts"
import { sql } from "../../src/query/sql.ts"
import { ColumnBuilder, integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"

const tables = {
  users: { id: serial().primaryKey(), name: text().notNull(), active: integer() },
  active_users: { id: integer(), name: text() },
  top_users: { id: integer() },
}
const probe = sumak({ dialect: pgDialect(), schema: defineSchema({ tables }) })

const activeUsers = (name = "active_users") =>
  createView(name).asSelect(probe.selectFrom("users").select("id", "name").build()).build()
const topUsers = () =>
  createView("top_users").asSelect(probe.selectFrom("active_users").select("id").build()).build()

function sqls(nodes: readonly DDLNode[]): string[] {
  const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables }) })
  return nodes.map((n) => compileDDL(db, n).sql)
}

describe("defineSchema", () => {
  it("returns a frozen branded object", () => {
    const s = defineSchema({ tables: { users: tables.users }, enums: { role: ["a", "b"] } })
    expect(Object.isFrozen(s)).toBe(true)
    expect(Object.isFrozen(s.objects.enums)).toBe(true)
    expect(Object.isFrozen(s.objects.enums["role"])).toBe(true)
    expect(s.__brand).toBe("sumak.schema")
  })

  it("rejects duplicate enum values", () => {
    expect(() => defineSchema({ tables: {}, enums: { role: ["a", "a"] } })).toThrow(/duplicate/)
  })

  it("rejects a view whose key differs from its node name", () => {
    expect(() => defineSchema({ tables: {}, views: { other: activeUsers() } })).toThrow(
      /does not match/,
    )
  })

  it("rejects a view without a SELECT", () => {
    expect(() => defineSchema({ tables: {}, views: { v: createView("v").build() } })).toThrow(
      /must be a create_view node with a SELECT/,
    )
  })

  it("feeds sumak({ schema }) with the same table typing", () => {
    const s = defineSchema({ tables: { users: tables.users } })
    const db = sumak({ dialect: pgDialect(), schema: s })
    expect(db.selectFrom("users").select("id").build().type).toBe("select")
  })
})

describe("diffSchemas with a Schema", () => {
  it("treats a plain tables record as a schema with only tables", () => {
    const withSchema = diffSchemas(
      defineSchema({ tables: {} }),
      defineSchema({ tables: { users: tables.users } }),
    )
    const plain = diffSchemas({}, { users: tables.users })
    expect(sqls(withSchema)).toEqual(sqls(plain))
  })

  it("accepts a Schema on one side and a record on the other", () => {
    const nodes = diffSchemas({}, defineSchema({ tables: { users: tables.users } }))
    expect(nodes.map((n) => n.type)).toEqual(["create_table"])
  })

  it("emits nothing when nothing changed", () => {
    const s = () =>
      defineSchema({
        tables: { users: tables.users, active_users: tables.active_users },
        enums: { role: ["a", "b"] },
        views: { active_users: activeUsers() },
      })
    expect(diffSchemas(s(), s())).toEqual([])
  })
})

describe("enums", () => {
  it("creates an added enum before the tables that use it", () => {
    const after = defineSchema({
      tables: {
        accounts: { id: serial().primaryKey(), role: new ColumnBuilder<string>("user_role") },
      },
      enums: { user_role: ["admin", "member"] },
    })
    const out = sqls(diffSchemas({}, after))
    expect(out[0]).toBe(`CREATE TYPE "user_role" AS ENUM ('admin', 'member')`)
    expect(out[1]).toContain('CREATE TABLE "accounts"')
  })

  it("drops a removed enum after the tables are dropped, gated as destructive", () => {
    const before = defineSchema({
      tables: {
        accounts: { id: serial().primaryKey(), role: new ColumnBuilder<string>("user_role") },
      },
      enums: { user_role: ["admin"] },
    })
    const after = defineSchema({ tables: {} })
    expect(() => diffSchemas(before, after)).toThrow(DestructiveMigrationError)
    const out = sqls(diffSchemas(before, after, { allowDestructive: true }))
    expect(out).toEqual(['DROP TABLE IF EXISTS "accounts"', 'DROP TYPE IF EXISTS "user_role"'])
  })

  it("skips enum drops with allowDestructive ignore", () => {
    const before = defineSchema({ tables: {}, enums: { user_role: ["admin"] } })
    expect(
      diffSchemas(before, defineSchema({ tables: {} }), { allowDestructive: "ignore" }),
    ).toEqual([])
  })

  it("refuses to drop an enum a surviving column still uses", () => {
    const t = { accounts: { id: serial(), role: new ColumnBuilder<string>("user_role") } }
    const before = defineSchema({ tables: t, enums: { user_role: ["a"] } })
    const after = defineSchema({ tables: t })
    expect(() => diffSchemas(before, after, { allowDestructive: true })).toThrow(/still uses it/)
  })

  it("appends new values with a plain ADD VALUE", () => {
    const out = sqls(
      diffSchemas(
        defineSchema({ tables: {}, enums: { r: ["a", "b"] } }),
        defineSchema({ tables: {}, enums: { r: ["a", "b", "c", "d"] } }),
      ),
    )
    expect(out).toEqual([`ALTER TYPE "r" ADD VALUE 'c'`, `ALTER TYPE "r" ADD VALUE 'd'`])
  })

  it("positions inserted values with BEFORE / AFTER", () => {
    const out = sqls(
      diffSchemas(
        defineSchema({ tables: {}, enums: { r: ["b", "d"] } }),
        defineSchema({ tables: {}, enums: { r: ["a", "b", "c", "d"] } }),
      ),
    )
    expect(out).toEqual([
      `ALTER TYPE "r" ADD VALUE 'a' BEFORE 'b'`,
      `ALTER TYPE "r" ADD VALUE 'c' AFTER 'b'`,
    ])
  })

  it("throws a clear error when a value is removed", () => {
    expect(() =>
      diffSchemas(
        defineSchema({ tables: {}, enums: { r: ["a", "b"] } }),
        defineSchema({ tables: {}, enums: { r: ["a"] } }),
      ),
    ).toThrow(/cannot remove value\(s\) 'b'.*rebuilding the type/)
  })

  it("throws a clear error when values are reordered", () => {
    expect(() =>
      diffSchemas(
        defineSchema({ tables: {}, enums: { r: ["a", "b"] } }),
        defineSchema({ tables: {}, enums: { r: ["b", "a"] } }),
      ),
    ).toThrow(/cannot reorder/)
  })

  it("is exported as EnumMigrationError", () => {
    expect(() =>
      diffSchemas(
        defineSchema({ tables: {}, enums: { r: ["a", "b"] } }),
        defineSchema({ tables: {}, enums: { r: ["b", "a"] } }),
      ),
    ).toThrow(EnumMigrationError)
  })

  it("prints CREATE TYPE on PostgreSQL only; the other dialects list the values on each column", () => {
    const mood = namedEnum("mood", ["a", "it's"])
    const schema = defineSchema({ tables: { t: { m: mood.column() } }, enums: [mood] })
    const plan = (dialect: SQLDialect): string[] => {
      const make = { pg: () => pgDialect(), mysql: () => mysqlDialect() }[dialect as "pg" | "mysql"]
      const db = sumak({ dialect: make(), schema })
      return planMigration(db, defineSchema({ tables: {} }), schema).steps.map((s) => s.sql)
    }
    expect(plan("pg")).toEqual([
      `CREATE TYPE "mood" AS ENUM ('a', 'it''s')`,
      'CREATE TABLE "t" ("m" mood)',
    ])
    expect(plan("mysql")).toEqual(["CREATE TABLE `t` (`m` enum('a','it''s'))"])
  })
})

describe("views", () => {
  const base = {
    users: tables.users,
    active_users: tables.active_users,
    top_users: tables.top_users,
  }

  it("creates an added view after the tables", () => {
    const out = sqls(
      diffSchemas(
        {},
        defineSchema({ tables: { users: tables.users }, views: { active_users: activeUsers() } }),
      ),
    )
    expect(out[0]).toContain('CREATE TABLE "users"')
    expect(out[1]).toMatch(/^CREATE VIEW "active_users" AS SELECT/)
  })

  it("orders views by the ones they read, not by an alias that names another view", () => {
    const raw = (name: string, text: string) =>
      createView(name)
        .asSelect(
          probe
            .selectFrom("users")
            .select({ x: sql`${sql.unsafe(text)}` })
            .build(),
        )
        .build()
    const names = (views: Record<string, ReturnType<typeof topUsers>>) =>
      diffSchemas({}, defineSchema({ tables: { users: tables.users }, views }))
        .filter((n) => n.type === "create_view")
        .map((n) => n.name)
    expect(
      names({ top_users: topUsers(), active_users: raw("active_users", "count(*) AS top_users") }),
    ).toEqual(["active_users", "top_users"])
    expect(
      names({
        a_first: raw("a_first", "(SELECT max(id) FROM z_last)"),
        z_last: raw("z_last", "1"),
      }),
    ).toEqual(["z_last", "a_first"])
  })

  it("drops a removed view before dropping tables, without the destructive gate", () => {
    const before = defineSchema({
      tables: { users: tables.users },
      views: { active_users: activeUsers() },
    })
    const out = sqls(diffSchemas(before, defineSchema({ tables: {} }), { allowDestructive: true }))
    expect(out).toEqual(['DROP VIEW IF EXISTS "active_users"', 'DROP TABLE IF EXISTS "users"'])
    const viewOnly = diffSchemas(before, defineSchema({ tables: { users: tables.users } }))
    expect(sqls(viewOnly)).toEqual(['DROP VIEW IF EXISTS "active_users"'])
  })

  it("recreates a changed view with DROP + CREATE", () => {
    const changed = createView("active_users")
      .asSelect(probe.selectFrom("users").select("id").build())
      .build()
    const out = sqls(
      diffSchemas(
        defineSchema({ tables: { users: tables.users }, views: { active_users: activeUsers() } }),
        defineSchema({ tables: { users: tables.users }, views: { active_users: changed } }),
      ),
    )
    expect(out).toHaveLength(2)
    expect(out[0]).toBe('DROP VIEW IF EXISTS "active_users"')
    expect(out[1]).toMatch(/^CREATE VIEW "active_users" AS SELECT/)
  })

  it("does not mark a view recreation or removal as destructive", () => {
    const changed = createView("active_users")
      .asSelect(probe.selectFrom("users").select("id").build())
      .build()
    const withView = defineSchema({
      tables: { users: tables.users },
      views: { active_users: activeUsers() },
    })
    const recreate = planMigration(
      probe,
      withView,
      defineSchema({ tables: { users: tables.users }, views: { active_users: changed } }),
    )
    expect(recreate.nodes.map((n) => n.type)).toEqual(["drop_view", "create_view"])
    expect(recreate.hasDestructiveSteps).toBe(false)
    expect(
      planMigration(probe, withView, defineSchema({ tables: { users: tables.users } }))
        .hasDestructiveSteps,
    ).toBe(false)
  })

  it("still marks table, column and type drops as destructive", () => {
    const withEnum = defineSchema({ tables: {}, enums: { role: ["a"] } })
    expect(
      planMigration(probe, withEnum, defineSchema({ tables: {} }), { allowDestructive: true })
        .hasDestructiveSteps,
    ).toBe(true)
    expect(
      planMigration(probe, { users: tables.users }, {}, { allowDestructive: true })
        .hasDestructiveSteps,
    ).toBe(true)
  })

  it("orders a view selecting from another view after it on create", () => {
    const out = sqls(
      diffSchemas(
        {},
        defineSchema({
          tables: base,
          views: { top_users: topUsers(), active_users: activeUsers() },
        }),
      ),
    )
    const iActive = out.findIndex((s) => s.includes('CREATE VIEW "active_users"'))
    const iTop = out.findIndex((s) => s.includes('CREATE VIEW "top_users"'))
    expect(iActive).toBeGreaterThan(-1)
    expect(iTop).toBeGreaterThan(iActive)
  })

  it("drops dependent views first and rebuilds them when a base view changes", () => {
    const v2 = createView("active_users")
      .asSelect(probe.selectFrom("users").select("name", "id").build())
      .build()
    const out = sqls(
      diffSchemas(
        defineSchema({
          tables: base,
          views: { active_users: activeUsers(), top_users: topUsers() },
        }),
        defineSchema({ tables: base, views: { active_users: v2, top_users: topUsers() } }),
      ),
    )
    expect(out.map((s) => s.split(" AS ")[0])).toEqual([
      'DROP VIEW IF EXISTS "top_users"',
      'DROP VIEW IF EXISTS "active_users"',
      'CREATE VIEW "active_users"',
      'CREATE VIEW "top_users"',
    ])
  })

  it("keeps views working on MySQL", () => {
    const db = sumak({ dialect: mysqlDialect(), schema: defineSchema({ tables }) })
    const plan = planMigration(
      db,
      defineSchema({ tables: { users: tables.users } }),
      defineSchema({ tables: { users: tables.users }, views: { active_users: activeUsers() } }),
    )
    expect(plan.steps[0]!.sql).toMatch(/^CREATE VIEW `active_users` AS SELECT/)
  })
})
