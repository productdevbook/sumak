import { describe, expect, it } from "vitest"

import type { ASTNode } from "../../src/ast/nodes.ts"
import { placeholder } from "../../src/builder/compiled.ts"
import { createRule } from "../../src/optimize/index.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { SumakConfig } from "../../src/sumak.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"
import { FN_CASES } from "../helpers/function-cases.ts"
import { dialects, tables } from "./fixture.ts"

const schema = defineSchema({ tables })

/** The path of the first object of a node that is not frozen; bound values are the caller's. */
function thawed(value: unknown, path = "node"): string | undefined {
  if (typeof value !== "object" || value === null) return undefined
  if (!Object.isFrozen(value)) return path
  const { type } = value as { type?: unknown }
  for (const [key, child] of Object.entries(value)) {
    if (type === "param" && (key === "value" || key === "codec")) continue
    if (type === "raw" && key === "params") continue
    if (type === "function_call" && key === "rules") continue
    const found = thawed(child, `${path}.${key}`)
    if (found !== undefined) return found
  }
  return undefined
}

function dbWith(config: Partial<SumakConfig<typeof schema, "pg">>) {
  const driver = mockDriver("pg", {
    query: async () => [{ id: 1, name: "a" }],
    execute: async () => ({ affected: 1 }),
    transaction: async () => {
      throw new Error("not used")
    },
  })
  return sumak({ dialect: dialects.pg, schema, driver, ...config })
}

type Db = ReturnType<typeof dbWith>

const statements: Record<string, (db: Db) => { toSQL(): unknown; build(): ASTNode }> = {
  select: (db) =>
    db
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
      .select(({ users }) => ({ id: users.id }))
      .where(({ users }) => users.id.in([1, 2]))
      .orderBy(({ users }) => users.id),
  insert: (db) =>
    db
      .insertInto("posts")
      .values([{ userId: 1, title: "a", views: 0 }])
      .returning("id"),
  update: (db) =>
    db
      .update("users")
      .set({ name: "a" })
      .where(({ users }) => users.id.eq(1))
      .returning("id"),
  delete: (db) =>
    db
      .deleteFrom("users")
      .where(({ users }) => users.id.eq(1))
      .returning("id"),
}

describe.each(Object.entries(statements))("the nodes of a %s", (_name, make) => {
  it("are frozen for a before-hook and an after-hook", () => {
    const seen: ASTNode[] = []
    make(
      dbWith({
        hooks: {
          "query:before": (ctx) => {
            seen.push(ctx.node)
          },
        },
      }),
    ).toSQL()
    expect(seen.map((node) => thawed(node))).toEqual([undefined])
  })

  it("are frozen when the hook is registered after the first compile", () => {
    const seen: ASTNode[] = []
    const db = dbWith({})
    const query = make(db)
    query.toSQL()
    db.hook("query:before", (ctx) => {
      seen.push(ctx.node)
    })
    query.toSQL()
    expect(seen.map((node) => thawed(node))).toEqual([undefined])
  })

  it("are frozen for a plugin that rewrites statements", () => {
    const seen: ASTNode[] = []
    const plugin: SumakPlugin = {
      name: "spy",
      transformNode(node) {
        seen.push(node)
        return node
      },
    }
    make(dbWith({ plugins: [plugin] })).toSQL()
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.map((node) => thawed(node)).filter((path) => path !== undefined)).toEqual([])
  })

  it("are frozen for a rewrite rule", () => {
    const seen: ASTNode[] = []
    const rule = createRule({
      name: "spy",
      match: (node) => {
        seen.push(node)
        return false
      },
      apply: (node) => node,
    })
    make(dbWith({ optimize: { rules: [rule] } })).toSQL()
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.map((node) => thawed(node)).filter((path) => path !== undefined)).toEqual([])
  })

  it("hold frozen parameters for a hook that runs after the printer", () => {
    const params: ASTNode[] = []
    const collect = (value: unknown): void => {
      if (typeof value !== "object" || value === null) return
      if ((value as { type?: unknown }).type === "param") params.push(value as ASTNode)
      else for (const child of Object.values(value)) collect(child)
    }
    const db = dbWith({})
    const alone = make(db).toSQL()
    db.hook("query:after", (ctx) => collect(ctx.node))
    const compiled = make(db).toSQL()
    expect(params.length).toBeGreaterThan(0)
    expect(params.filter((param) => !Object.isFrozen(param))).toEqual([])
    expect(compiled).toEqual(alone)
  })

  it("are frozen when build() is called after toSQL()", () => {
    const query = make(dbWith({}))
    query.toSQL()
    const node = query.build()
    expect(thawed(node)).toBeUndefined()
    expect(query.build()).toBe(node)
  })
})

describe("the node a result plugin and a result hook receive", () => {
  it("is frozen", async () => {
    const seen: (ASTNode | undefined)[] = []
    const plugin: SumakPlugin = {
      name: "spy",
      perRow: true,
      transformResult(rows, ctx) {
        seen.push(ctx?.node)
        return rows
      },
    }
    await dbWith({ plugins: [plugin] })
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.in([1]))
      .many()
    const db = dbWith({})
    db.hook("result:transform", (rows, ctx) => {
      seen.push(ctx?.node)
      return rows
    })
    await db
      .update("users")
      .set({ name: "a" })
      .where(({ users }) => users.id.eq(1))
      .returning("id")
      .many()
    await db.selectFrom("users").select("id").first()
    expect(seen).toHaveLength(3)
    expect(seen.every((node) => node !== undefined)).toBe(true)
    expect(seen.map((node) => thawed(node))).toEqual([undefined, undefined, undefined])
  })
})

describe("the node of a compiled query and of an EXPLAIN", () => {
  it("is frozen", () => {
    const db = dbWith({})
    const byId = db
      .update("users")
      .set({ name: "a" })
      .where(({ users }) => users.id.eq(placeholder("id")))
      .toCompiled<{ id: number }>()
    expect(thawed(byId.node)).toBeUndefined()
    const find = db.selectFrom("users").select("id").toCompiled()
    expect(thawed(find.node)).toBeUndefined()
    const plan = db
      .deleteFrom("users")
      .where(({ users }) => users.id.eq(1))
      .explain()
    expect(thawed(plan.build().statement)).toBeUndefined()
  })
})

describe("an expression the caller keeps", () => {
  it("cannot change a statement that was built from it", () => {
    const db = dbWith({})
    let kept: unknown
    const query = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => {
        const listed = users.id.in([1, 2])
        kept = listed.node
        return listed
      })
    const before = query.toSQL()
    const { values } = kept as { values: unknown[] }
    expect(() => values.push({ type: "literal", value: 3 })).toThrow(TypeError)
    expect(query.toSQL()).toEqual(before)
  })

  it("is frozen with everything in it, whatever function made it", () => {
    for (const { id, build } of FN_CASES) expect(thawed(build().node), id).toBeUndefined()
  })
})
