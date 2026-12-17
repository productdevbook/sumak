import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { col, eq, fn, lit } from "../../src/ast/expression.ts"
import type { ExpressionNode } from "../../src/ast/nodes.ts"
import { createFunction } from "../../src/builder/ddl/function.ts"
import { createPolicy } from "../../src/builder/ddl/policy.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { sqlFn } from "../../src/pg.ts"
import { sql } from "../../src/query/sql.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite

beforeEach(async () => {
  pg = await sharedPglite()
})

const tables = { srp_orders: { id: serial().primaryKey(), owner: text().notNull() } }

const whoami = (returns: string) =>
  createFunction("srp_me")
    .returns(returns)
    .languageSql()
    .stable()
    .body(() => sqlFn("current_setting", sql.lit("app.user")))
    .build()

const ownerPolicy = (using: ExpressionNode = eq(col("owner"), fn("srp_me", []))) =>
  createPolicy("srp_owner").on("srp_orders").for("SELECT").using(using).build()

const schemaWith = (returns: string, using?: ExpressionNode) =>
  defineSchema({
    tables,
    rls: { srp_orders: "enable" },
    functions: [whoami(returns)],
    policies: [using ? ownerPolicy(using) : ownerPolicy()],
  })

const asTester = async (user: string): Promise<string[]> => {
  await pg.query("SELECT set_config('app.user', $1, false)", [user])
  await pg.query("SET ROLE srp_tester")
  try {
    const res = await pg.query<{ owner: string }>("SELECT owner FROM srp_orders ORDER BY id")
    return res.rows.map((r) => r.owner)
  } finally {
    await pg.query("RESET ROLE")
  }
}

const n = async (sql: string): Promise<number> => (await pg.query<{ n: number }>(sql)).rows[0]!.n

describe("schema rls and policies — pglite", () => {
  it("filters rows, alters the policy, survives a function rebuild, and removes cleanly", async () => {
    const v1 = schemaWith("text")
    const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema: v1 })
    await applyMigration(db, {}, v1)

    await pg.query("CREATE ROLE srp_tester")
    await pg.query("GRANT SELECT ON srp_orders TO srp_tester")
    await pg.query("INSERT INTO srp_orders (owner) VALUES ('alice'), ('bob'), ('alice')")

    expect(await asTester("alice")).toEqual(["alice", "alice"])
    expect(await asTester("bob")).toEqual(["bob"])
    expect(await n("SELECT count(*)::int AS n FROM pg_policy")).toBe(1)

    const v2 = schemaWith("text", lit(true))
    await applyMigration(db, v1, v2)
    expect(await asTester("bob")).toEqual(["alice", "bob", "alice"])

    const v3 = schemaWith("varchar")
    await applyMigration(db, v2, v3)
    expect(
      (
        await pg.query<{ t: string }>(
          "SELECT pg_get_function_result(oid) AS t FROM pg_proc WHERE proname = 'srp_me'",
        )
      ).rows[0]!.t,
    ).toBe("character varying")
    expect(await asTester("alice")).toEqual(["alice", "alice"])
    expect(await asTester("bob")).toEqual(["bob"])

    await applyMigration(db, v3, defineSchema({ tables }))
    expect(await n("SELECT count(*)::int AS n FROM pg_policy")).toBe(0)
    expect(await n("SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'srp_me'")).toBe(0)
    expect(
      await n(
        "SELECT count(*)::int AS n FROM pg_class WHERE relname = 'srp_orders' AND relrowsecurity",
      ),
    ).toBe(0)
    expect(await asTester("bob")).toEqual(["alice", "bob", "alice"])
  })

  it("force applies rls to the owner and no_force releases it", async () => {
    const v1 = defineSchema({ tables, rls: { srp_orders: "force" } })
    const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema: v1 })
    await applyMigration(db, {}, v1)
    const flags = async () =>
      (
        await pg.query<{ rs: boolean; rf: boolean }>(
          "SELECT relrowsecurity AS rs, relforcerowsecurity AS rf FROM pg_class WHERE relname = 'srp_orders'",
        )
      ).rows[0]!
    expect(await flags()).toEqual({ rs: true, rf: true })

    const v2 = defineSchema({ tables, rls: { srp_orders: "enable" } })
    await applyMigration(db, v1, v2)
    expect(await flags()).toEqual({ rs: true, rf: false })
  })
})
