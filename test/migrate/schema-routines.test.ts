import { describe, expect, it } from "vitest"

import type { DDLNode } from "../../src/ast/ddl-nodes.ts"
import { createFunction, arg } from "../../src/builder/ddl/function.ts"
import { createTrigger } from "../../src/builder/ddl/trigger.ts"
import { compileDDL } from "../../src/ddl.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { InvalidDdlError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { DestructiveMigrationError, diffSchemas } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { integer, serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { typedAdd, typedLit } from "../helpers/typed-expression.ts"

const tables = { items: { id: serial().primaryKey(), qty: integer() } }

const bump = (name = "bump", n = 1) =>
  createFunction(name)
    .args({ x: arg("integer") })
    .returns("integer")
    .languageSql()
    .body(({ x }) => typedAdd(x, typedLit(n)))
    .build()

const guard = (n = 1) =>
  createFunction("guard")
    .returns("trigger")
    .plpgsql((b) => {
      b.return(typedLit(n))
    })

const trig = (name = "items_guard", fn = "guard") =>
  createTrigger(name).on("items").before("INSERT").forEachRow().executeFunction(fn).build()

const sql = (nodes: readonly DDLNode[]): string[] => {
  const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables }) })
  return nodes.map((n) => compileDDL(db, n).sql)
}
const head = (nodes: readonly DDLNode[]): string[] =>
  sql(nodes).map((s) => s.split(" RETURNS ")[0]!.split(" BEFORE ")[0]!)

const empty = defineSchema({ tables })

describe("defineSchema functions and triggers", () => {
  it("freezes the nodes and accepts a TypedFunction or a bare node", () => {
    const s = defineSchema({ tables, functions: [bump(), guard().buildNode()], triggers: [trig()] })
    expect(Object.isFrozen(s.objects.functions)).toBe(true)
    expect(Object.isFrozen(s.objects.functions[0])).toBe(true)
    expect(s.objects.functions.map((f) => f.name)).toEqual(["bump", "guard"])
    expect(Object.isFrozen(s.objects.triggers[0])).toBe(true)
  })

  it("rejects the same function signature twice but allows overloads", () => {
    expect(() => defineSchema({ tables, functions: [bump(), bump()] })).toThrow(/defined twice/)
    const two = createFunction("bump")
      .args({ x: arg("integer"), y: arg("integer") })
      .returns("integer")
      .languageSql()
      .body(({ x }) => x)
      .build()
    expect(defineSchema({ tables, functions: [bump(), two] }).objects.functions).toHaveLength(2)
  })

  it("rejects a duplicate trigger and a half-built trigger", () => {
    expect(() => defineSchema({ tables, triggers: [trig(), trig()] })).toThrow(/defined twice/)
    expect(() => defineSchema({ tables, triggers: [createTrigger("t").build()] })).toThrow(
      /triggers must be/,
    )
  })

  it("rejects a function entry that is not a create_function node", () => {
    expect(() => defineSchema({ tables, functions: [{ type: "drop_function" } as never] })).toThrow(
      /functions must be/,
    )
  })
})

describe("function and trigger creation order", () => {
  it("creates tables, views, functions, then triggers", () => {
    const out = diffSchemas(
      {},
      defineSchema({ tables, functions: [guard().buildNode()], triggers: [trig()] }),
    )
    expect(out.map((n) => n.type)).toEqual(["create_table", "create_function", "create_trigger"])
  })

  it("creates a function before the function that calls it", () => {
    const callee = bump("callee")
    const caller = createFunction("caller")
      .args({ x: arg("integer") })
      .returns("integer")
      .languageSql()
      .body(({ x }) => callee.call({ x }))
      .build()
    const out = diffSchemas({}, defineSchema({ tables: {}, functions: [caller, callee] }))
    expect(head(out).map((s) => s.match(/FUNCTION "(\w+)"/)![1])).toEqual(["callee", "caller"])
    const dropped = diffSchemas(defineSchema({ tables: {}, functions: [caller, callee] }), {})
    expect(dropped.map((n) => (n as { name: string }).name)).toEqual(["caller", "callee"])
  })

  it("emits nothing when only the orReplace flag differs", () => {
    const a = defineSchema({ tables, functions: [guard().buildNode()] })
    const b = defineSchema({ tables, functions: [guard().orReplace().buildNode()] })
    expect(diffSchemas(a, b)).toEqual([])
  })
})

describe("function identity and change kind", () => {
  it("keys on schema, name and argument types so overloads are independent", () => {
    const wide = createFunction("bump")
      .args({ x: arg("integer"), y: arg("integer") })
      .returns("integer")
      .languageSql()
      .body(({ x }) => x)
      .build()
    const out = diffSchemas(
      defineSchema({ tables, functions: [bump()] }),
      defineSchema({ tables, functions: [bump(), wide] }),
    )
    expect(out.map((n) => n.type)).toEqual(["create_function"])
    expect(sql(out)[0]).toContain('"bump"("x" integer, "y" integer)')
  })

  it("replaces only the overload whose body changed", () => {
    const wide = (n: number) =>
      createFunction("bump")
        .args({ x: arg("integer"), y: arg("integer") })
        .returns("integer")
        .languageSql()
        .body(({ x }) => typedAdd(x, typedLit(n)))
        .build()
    const out = diffSchemas(
      defineSchema({ tables, functions: [bump(), wide(1)] }),
      defineSchema({ tables, functions: [bump(), wide(2)] }),
    )
    expect(out).toHaveLength(1)
    expect(sql(out)[0]).toMatch(/^CREATE OR REPLACE FUNCTION "bump"\("x" integer, "y" integer\)/)
  })

  it("treats a schema-qualified function as a different function", () => {
    const qualified = createFunction("bump", "app")
      .args({ x: arg("integer") })
      .returns("integer")
      .languageSql()
      .body(({ x }) => x)
      .build()
    const out = diffSchemas(
      defineSchema({ tables, functions: [bump()] }),
      defineSchema({ tables, functions: [bump(), qualified] }),
    )
    expect(sql(out)[0]).toMatch(/^CREATE FUNCTION "app"\."bump"/)
  })

  it("changes a body with CREATE OR REPLACE", () => {
    const out = diffSchemas(
      defineSchema({ tables, functions: [bump("bump", 1)] }),
      defineSchema({ tables, functions: [bump("bump", 2)] }),
    )
    expect(sql(out)).toEqual([
      'CREATE OR REPLACE FUNCTION "bump"("x" integer) RETURNS integer LANGUAGE sql AS $$ SELECT ("x" + 2) $$',
    ])
  })

  it.each([
    ["volatility", (b: ReturnType<typeof base>) => b.immutable()],
    ["strictness", (b: ReturnType<typeof base>) => b.strict()],
    ["security", (b: ReturnType<typeof base>) => b.security("definer")],
    ["parallel", (b: ReturnType<typeof base>) => b.parallel("safe")],
  ])("changes %s with CREATE OR REPLACE", (_label, tweak) => {
    const out = diffSchemas(
      defineSchema({ tables, functions: [base().build()] }),
      defineSchema({ tables, functions: [tweak(base()).build()] }),
    )
    expect(out.map((n) => n.type)).toEqual(["create_function"])
    expect(sql(out)[0]).toMatch(/^CREATE OR REPLACE FUNCTION/)
  })

  it("changes the language with CREATE OR REPLACE", () => {
    const out = diffSchemas(
      defineSchema({ tables, functions: [base().build()] }),
      defineSchema({ tables, functions: [base().languagePlpgsql().build()] }),
    )
    expect(sql(out)[0]).toMatch(/^CREATE OR REPLACE FUNCTION .* LANGUAGE plpgsql/)
  })

  it("drops and recreates when the return type changes", () => {
    const out = diffSchemas(
      defineSchema({ tables, functions: [base().build()] }),
      defineSchema({ tables, functions: [base().returns("bigint").build()] }),
    )
    expect(sql(out).map((s) => s.split(" RETURNS ")[0])).toEqual([
      'DROP FUNCTION IF EXISTS "bump"(integer)',
      'CREATE FUNCTION "bump"("x" integer)',
    ])
  })

  it("drops and recreates when an argument is renamed", () => {
    const renamed = createFunction("bump")
      .args({ y: arg("integer") })
      .returns("integer")
      .languageSql()
      .body(({ y }) => y)
      .build()
    const out = diffSchemas(
      defineSchema({ tables, functions: [bump()] }),
      defineSchema({ tables, functions: [renamed] }),
    )
    expect(out.map((n) => n.type)).toEqual(["drop_function", "create_function"])
    expect(sql(out)[1]).not.toContain("OR REPLACE")
  })

  it("drops and recreates when an argument default changes", () => {
    const withDefault = (n: number) =>
      createFunction("bump")
        .args({ x: arg("integer", { default: typedLit(n) }) })
        .returns("integer")
        .languageSql()
        .body(({ x }) => x)
        .build()
    const out = diffSchemas(
      defineSchema({ tables, functions: [withDefault(1)] }),
      defineSchema({ tables, functions: [withDefault(2)] }),
    )
    expect(out.map((n) => n.type)).toEqual(["drop_function", "create_function"])
  })

  it("drops a removed function without the destructive gate", () => {
    const out = diffSchemas(defineSchema({ tables, functions: [bump()] }), empty)
    expect(sql(out)).toEqual(['DROP FUNCTION IF EXISTS "bump"(integer)'])
  })

  it("keeps a removed function under allowDestructive ignore", () => {
    const out = diffSchemas(defineSchema({ tables, functions: [bump()] }), empty, {
      allowDestructive: "ignore",
    })
    expect(out).toEqual([])
  })
})

function base() {
  return createFunction("bump")
    .args({ x: arg("integer") })
    .returns("integer")
    .languageSql()
    .body(({ x }) => typedAdd(x, typedLit(1)))
}

describe("trigger changes", () => {
  const withTrigger = (t = trig(), fn = guard(1)) =>
    defineSchema({ tables, functions: [fn.buildNode()], triggers: [t] })

  it("drops and recreates a changed trigger", () => {
    const changed = createTrigger("items_guard")
      .on("items")
      .after("UPDATE")
      .forEachRow()
      .executeFunction("guard")
      .build()
    const out = diffSchemas(withTrigger(), withTrigger(changed))
    const [drop, create] = sql(out)
    expect(drop).toBe('DROP TRIGGER IF EXISTS "items_guard" ON "items"')
    expect(create).toMatch(/^CREATE TRIGGER "items_guard" AFTER UPDATE ON "items"/)
  })

  it("keys a trigger on table and name", () => {
    const other = createTrigger("items_guard")
      .on("elsewhere")
      .before("INSERT")
      .forEachRow()
      .executeFunction("guard")
      .build()
    const out = diffSchemas(
      withTrigger(),
      defineSchema({ tables, functions: [guard(1).buildNode()], triggers: [trig(), other] }),
    )
    expect(out.map((n) => n.type)).toEqual(["create_trigger"])
  })

  it("drops a removed trigger without the destructive gate", () => {
    const out = diffSchemas(
      withTrigger(),
      defineSchema({ tables, functions: [guard(1).buildNode()] }),
    )
    expect(sql(out)).toEqual(['DROP TRIGGER IF EXISTS "items_guard" ON "items"'])
  })

  it("leaves a trigger on a dropped table to DROP TABLE", () => {
    const out = diffSchemas(
      defineSchema({ tables, triggers: [trig()] }),
      defineSchema({ tables: {} }),
      { allowDestructive: true },
    )
    expect(out.map((n) => n.type)).toEqual(["drop_table"])
  })

  it("still drops the trigger first when its function is dropped with the table", () => {
    const out = diffSchemas(withTrigger(), defineSchema({ tables: {} }), { allowDestructive: true })
    expect(out.map((n) => n.type)).toEqual(["drop_trigger", "drop_function", "drop_table"])
  })

  it("creates a trigger after its function and table", () => {
    const out = diffSchemas({}, withTrigger())
    expect(out.map((n) => n.type)).toEqual(["create_table", "create_function", "create_trigger"])
  })

  it("does not touch a trigger whose function only gets a new body", () => {
    const out = diffSchemas(withTrigger(trig(), guard(1)), withTrigger(trig(), guard(2)))
    expect(out.map((n) => n.type)).toEqual(["create_function"])
    expect(sql(out)[0]).toMatch(/^CREATE OR REPLACE FUNCTION "guard"/)
  })

  it("rebuilds the dependent trigger around a function drop and create", () => {
    const widened = createFunction("guard")
      .returns("trigger")
      .plpgsql((b) => {
        b.return(typedLit(1))
      })
      .returns("bigint")
    const out = diffSchemas(withTrigger(), withTrigger(trig(), widened))
    expect(out.map((n) => n.type)).toEqual([
      "drop_trigger",
      "drop_function",
      "create_function",
      "create_trigger",
    ])
    expect(sql(out)[3]).toMatch(/^CREATE TRIGGER "items_guard"/)
  })

  it("drops a trigger before the function that a plan removes", () => {
    const out = diffSchemas(withTrigger(), defineSchema({ tables }))
    expect(out.map((n) => n.type)).toEqual(["drop_trigger", "drop_function"])
  })

  it("places routine drops before view and table drops", () => {
    const out = diffSchemas(
      defineSchema({ tables, functions: [guard().buildNode()], triggers: [trig()] }),
      defineSchema({ tables: {} }),
      { allowDestructive: true },
    )
    expect(out.map((n) => n.type)).toEqual(["drop_trigger", "drop_function", "drop_table"])
  })

  it("requires allowDestructive only for the table, not the routines", () => {
    expect(() => diffSchemas(withTrigger(), defineSchema({ tables: {} }))).toThrow(
      DestructiveMigrationError,
    )
  })
})

describe("non-PG dialects", () => {
  it("refuses functions at plan time", () => {
    const db = sumak({ dialect: mysqlDialect(), schema: defineSchema({ tables }) })
    expect(() =>
      planMigration(db, empty, defineSchema({ tables, functions: [guard().buildNode()] })),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("refuses a trigger that has only a function at plan time", () => {
    const db = sumak({ dialect: mysqlDialect(), schema: defineSchema({ tables }) })
    expect(() => planMigration(db, empty, defineSchema({ tables, triggers: [trig()] }))).toThrow(
      InvalidDdlError,
    )
  })
})
