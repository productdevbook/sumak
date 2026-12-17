import { describe, expect, it } from "vitest"

import type { CreatePolicyNode, DDLNode } from "../../src/ast/ddl-nodes.ts"
import { col, eq, fn, lit } from "../../src/ast/expression.ts"
import { typedEq, typedLit } from "../../src/ast/typed-expression.ts"
import { createView } from "../../src/builder/ddl/create-view.ts"
import { arg, createFunction } from "../../src/builder/ddl/function.ts"
import { createPolicy } from "../../src/builder/ddl/policy.ts"
import { compileDDL } from "../../src/ddl.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { DestructiveMigrationError, diffSchemas } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const tables = { orders: { id: serial().primaryKey(), owner: text().notNull() } }
const probe = sumak({ dialect: pgDialect(), schema: defineSchema({ tables }) })

const mine = eq(col("owner"), lit("me"))
const policy = (name = "own", patch: Partial<CreatePolicyNode> = {}): CreatePolicyNode => ({
  ...createPolicy(name).on("orders").using(mine).build(),
  ...patch,
})

const sqls = (nodes: readonly DDLNode[]): string[] => nodes.map((n) => compileDDL(probe, n).sql)
const types = (nodes: readonly DDLNode[]): string[] => nodes.map((n) => n.type)

const base = defineSchema({ tables })
const rlsOn = (extra: Partial<Parameters<typeof defineSchema>[0]> = {}) =>
  defineSchema({ tables, rls: { orders: "enable" }, ...extra })

describe("defineSchema rls and policies", () => {
  it("freezes rls and policies", () => {
    const s = rlsOn({ policies: [policy()] })
    expect(Object.isFrozen(s.objects.rls)).toBe(true)
    expect(Object.isFrozen(s.objects.policies)).toBe(true)
    expect(Object.isFrozen(s.objects.policies[0])).toBe(true)
  })

  it("rejects a policy on a table without rls", () => {
    expect(() => defineSchema({ tables, policies: [policy()] })).toThrow(
      /policy "own" is on "orders" but rls is not enabled/,
    )
  })

  it("rejects rls on an unknown table and an unknown mode", () => {
    expect(() => defineSchema({ tables, rls: { nope: "enable" } })).toThrow(/not listed in tables/)
    expect(() => defineSchema({ tables, rls: { orders: "on" as never } })).toThrow(
      /must be "enable" or "force"/,
    )
  })

  it("rejects duplicate policies and non-policy nodes", () => {
    expect(() => rlsOn({ policies: [policy(), policy()] })).toThrow(/defined twice/)
    expect(() => rlsOn({ policies: [{ type: "drop_policy" } as never] })).toThrow(/createPolicy/)
  })

  it("allows the same policy name on different tables", () => {
    const two = { ...tables, items: { id: serial().primaryKey() } }
    const s = defineSchema({
      tables: two,
      rls: { orders: "enable", items: "enable" },
      policies: [policy(), { ...policy(), table: "items" }],
    })
    expect(s.objects.policies).toHaveLength(2)
  })
})

describe("rls toggles", () => {
  it("enables rls after the table is created, then creates policies", () => {
    const out = diffSchemas({}, rlsOn({ policies: [policy()] }))
    expect(types(out)).toEqual(["create_table", "alter_table", "create_policy"])
    expect(sqls(out)[1]).toBe('ALTER TABLE "orders" ENABLE ROW LEVEL SECURITY')
  })

  it("force adds FORCE after ENABLE", () => {
    const out = diffSchemas(base, defineSchema({ tables, rls: { orders: "force" } }))
    expect(sqls(out)).toEqual([
      'ALTER TABLE "orders" ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY',
    ])
  })

  it("enable to force and back", () => {
    const forced = defineSchema({ tables, rls: { orders: "force" } })
    expect(sqls(diffSchemas(rlsOn(), forced))).toEqual([
      'ALTER TABLE "orders" FORCE ROW LEVEL SECURITY',
    ])
    expect(sqls(diffSchemas(forced, rlsOn()))).toEqual([
      'ALTER TABLE "orders" NO FORCE ROW LEVEL SECURITY',
    ])
  })

  it("removal disables rls, with NO FORCE first when forced, and is not gated", () => {
    expect(sqls(diffSchemas(rlsOn(), base))).toEqual([
      'ALTER TABLE "orders" DISABLE ROW LEVEL SECURITY',
    ])
    const forced = defineSchema({ tables, rls: { orders: "force" } })
    expect(sqls(diffSchemas(forced, base))).toEqual([
      'ALTER TABLE "orders" NO FORCE ROW LEVEL SECURITY, DISABLE ROW LEVEL SECURITY',
    ])
  })

  it("no change emits nothing", () => {
    expect(diffSchemas(rlsOn({ policies: [policy()] }), rlsOn({ policies: [policy()] }))).toEqual(
      [],
    )
  })

  it("a dropped table needs no rls disable", () => {
    const out = diffSchemas(rlsOn(), defineSchema({ tables: {} }), { allowDestructive: true })
    expect(types(out)).toEqual(["drop_table"])
  })
})

describe("policy diff", () => {
  const before = rlsOn({ policies: [policy()] })

  it("changing USING alters the policy in place", () => {
    const after = rlsOn({ policies: [policy("own", { using: eq(col("owner"), lit("you")) })] })
    const out = diffSchemas(before, after)
    expect(types(out)).toEqual(["alter_policy"])
    expect(sqls(out)[0]).toMatch(/^ALTER POLICY "own" ON "orders" USING/)
  })

  it("changing roles alters the policy and carries only what changed", () => {
    const after = rlsOn({ policies: [policy("own", { roles: ["app_user"] })] })
    const out = diffSchemas(before, after)
    expect(sqls(out)).toEqual(['ALTER POLICY "own" ON "orders" TO "app_user"'])
  })

  it("adding WITH CHECK alters the policy", () => {
    const after = rlsOn({ policies: [policy("own", { withCheck: mine })] })
    expect(types(diffSchemas(before, after))).toEqual(["alter_policy"])
  })

  it("dropping USING cannot be altered and recreates the policy", () => {
    const after = rlsOn({ policies: [policy("own", { using: undefined, withCheck: mine })] })
    expect(types(diffSchemas(before, after))).toEqual(["drop_policy", "create_policy"])
  })

  it("clearing roles recreates the policy", () => {
    const withRoles = rlsOn({ policies: [policy("own", { roles: ["app_user"] })] })
    expect(types(diffSchemas(withRoles, before))).toEqual(["drop_policy", "create_policy"])
  })

  it("changing the command recreates the policy", () => {
    const after = rlsOn({ policies: [policy("own", { forCommand: "SELECT" })] })
    expect(types(diffSchemas(before, after))).toEqual(["drop_policy", "create_policy"])
  })

  it("ALL and an unset command are the same", () => {
    const after = rlsOn({ policies: [policy("own", { forCommand: "ALL" })] })
    expect(diffSchemas(before, after)).toEqual([])
  })

  it("changing permissive to restrictive recreates the policy", () => {
    const after = rlsOn({ policies: [policy("own", { restrictive: true })] })
    expect(types(diffSchemas(before, after))).toEqual(["drop_policy", "create_policy"])
  })

  it("a removed policy is dropped without allowDestructive", () => {
    const out = diffSchemas(before, rlsOn())
    expect(sqls(out)).toEqual(['DROP POLICY IF EXISTS "own" ON "orders"'])
  })

  it("a policy added later is created", () => {
    expect(types(diffSchemas(rlsOn(), before))).toEqual(["create_policy"])
  })

  it("policies on a dropped table are not dropped separately", () => {
    const out = diffSchemas(before, defineSchema({ tables: {} }), { allowDestructive: true })
    expect(types(out)).toEqual(["drop_table"])
  })

  it("allowDestructive ignore keeps removed policies and rls", () => {
    expect(diffSchemas(before, base, { allowDestructive: "ignore" })).toEqual([])
  })

  it("drops policies before disabling rls", () => {
    const out = diffSchemas(before, base)
    expect(types(out)).toEqual(["drop_policy", "alter_table"])
  })

  it("accepts a plain tables record on either side", () => {
    expect(types(diffSchemas(tables, before))).toEqual(["alter_table", "create_policy"])
  })
})

describe("function dependents", () => {
  const isMine = (returns = "boolean") =>
    createFunction("is_mine")
      .args({ o: arg("text") })
      .returns(returns)
      .languageSql()
      .body(({ o }) => typedEq(o, typedLit("me")))
      .build()

  const callsIsMine = createFunction("wrap_mine")
    .args({ o: arg("text") })
    .returns("boolean")
    .languageSql()
    .body(({ o }) => isMine().call({ o }) as never)
    .build()

  const policyCalling = (): CreatePolicyNode =>
    policy("own", { using: fn("is_mine", [col("owner")]) })

  const viewCalling = createView("my_orders")
    .asSelect(
      probe
        .selectFrom("orders")
        .select("id")
        .where(({ orders }) => isMine().call({ o: orders.owner }) as never)
        .build(),
    )
    .build()

  const full = (returns = "boolean") =>
    defineSchema({
      tables,
      rls: { orders: "enable" },
      functions: [isMine(returns), callsIsMine],
      views: { my_orders: viewCalling },
      policies: [policyCalling()],
    })

  it("a rebuilt function drops and recreates every dependent in order", () => {
    const out = diffSchemas(full(), full("integer"))
    expect(types(out)).toEqual([
      "drop_policy",
      "drop_view",
      "drop_function",
      "drop_function",
      "create_function",
      "create_function",
      "create_view",
      "create_policy",
    ])
    const names = out
      .filter((n) => n.type.endsWith("function"))
      .map((n) => (n as { name: string }).name)
    expect(names).toEqual(["wrap_mine", "is_mine", "is_mine", "wrap_mine"])
  })

  it("a replaced function (body change only) leaves dependents alone", () => {
    const changed = defineSchema({
      tables,
      rls: { orders: "enable" },
      functions: [
        createFunction("is_mine")
          .args({ o: arg("text") })
          .returns("boolean")
          .languageSql()
          .body(({ o }) => typedEq(o, typedLit("you")))
          .build(),
        callsIsMine,
      ],
      views: { my_orders: viewCalling },
      policies: [policyCalling()],
    })
    expect(types(diffSchemas(full(), changed))).toEqual(["create_function"])
  })

  it("removing a function still called by the target schema throws, naming both", () => {
    const without = defineSchema({
      tables,
      rls: { orders: "enable" },
      policies: [policyCalling()],
    })
    expect(() => diffSchemas(full(), without)).toThrow(
      /cannot remove function "is_mine": policy "own" on "orders" in the target schema still calls it/,
    )
    const viewOnly = defineSchema({ tables, views: { my_orders: viewCalling } })
    expect(() => diffSchemas(full(), viewOnly)).toThrow(/view "my_orders"/)
    const fnOnly = defineSchema({ tables, functions: [callsIsMine] })
    expect(() => diffSchemas(full(), fnOnly)).toThrow(/function "wrap_mine"/)
  })

  it("removing a function together with its dependents drops dependents first", () => {
    const out = diffSchemas(full(), defineSchema({ tables }))
    expect(types(out)).toEqual([
      "drop_policy",
      "alter_table",
      "drop_view",
      "drop_function",
      "drop_function",
    ])
  })

  it("a policy on a dropped table is still dropped when it calls a dropped function", () => {
    const out = diffSchemas(full(), defineSchema({ tables: {} }), { allowDestructive: true })
    expect(types(out).slice(0, 1)).toEqual(["drop_policy"])
    expect(types(out)).toContain("drop_table")
  })
})

describe("non-PG dialects", () => {
  it("refuse rls and policies at compile", () => {
    const db = sumak({ dialect: mysqlDialect(), schema: defineSchema({ tables }) })
    expect(() => planMigration(db, base, rlsOn(), {})).toThrow(UnsupportedDialectFeatureError)
    expect(() => planMigration(db, {}, rlsOn({ policies: [policy()] }), {})).toThrow(
      UnsupportedDialectFeatureError,
    )
  })

  it("the destructive gate is untouched by policy-only changes", () => {
    expect(() => diffSchemas(rlsOn({ policies: [policy()] }), base)).not.toThrow(
      DestructiveMigrationError,
    )
  })
})
