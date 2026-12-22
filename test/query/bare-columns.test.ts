import { describe, expect, it } from "vitest"

import type { ASTNode, UpdateNode } from "../../src/ast/nodes.ts"
import { statementInfoOf } from "../../src/driver/statement.ts"
import type { DriverCapabilities } from "../../src/driver/types.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { and, exists, not } from "../../src/query/expression.ts"
import { coalesce, count, max } from "../../src/query/functions.ts"
import { jsonArrayFrom } from "../../src/query/json-from.ts"
import { sql } from "../../src/query/sql.ts"
import { bigint, integer, jsonb, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { CompiledQuery } from "../../src/types.ts"
import { mockDriver } from "../helpers/driver.ts"
import { dialects } from "./fixture.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      email: text().sensitive(),
      total: bigint(),
      settings: jsonb(),
    },
    posts: { id: serial().primaryKey(), userId: integer().notNull(), title: text().notNull() },
  },
})

type Name = keyof typeof dialects
// The same query is built for every dialect, so its types are not one dialect's.
type Loose = any

const names = Object.keys(dialects) as Name[]

function make(name: Name, config: Loose = {}): Loose {
  return sumak({ dialect: dialects[name], schema, ...config } as Loose)
}

const users = (db: Loose): Loose => db.selectFrom("users")

const queries: Record<string, (db: Loose) => { toSQL(): CompiledQuery }> = {
  "a condition": (db) =>
    users(db)
      .select(({ users: u }: Loose) => ({ id: u.id, top: max(u.total) }))
      .where(({ users: u }: Loose) => and(u.total.gt(1n), u.email.eq("a")))
      .orderBy(({ users: u }: Loose) => u.name),
  "an alias": (db) =>
    db
      .selectFrom("users", "u")
      .select(({ u }: Loose) => ({ id: u.id }))
      .where(({ u }: Loose) => u.total.in([1n, 2n])),
  "a call next to a value": (db) =>
    users(db)
      .select("id")
      .where(({ users: u }: Loose) => coalesce(u.total, 0n as Loose).gt(5n)),
  "a correlated subquery": (db) =>
    users(db)
      .select("id")
      .where(({ users: u }: Loose) =>
        and(
          not(
            exists(
              db
                .selectFrom("posts")
                .select("id")
                .where(({ posts }: Loose) => posts.userId.eq(u.id)),
            ),
          ),
          u.total.eq(3n),
        ),
      ),
  "a subquery of the same table": (db) =>
    users(db)
      .select("id")
      .where(({ users: u }: Loose) =>
        u.id.in(
          users(db)
            .select("id")
            .where(({ users: inner }: Loose) => inner.name.eq("a")),
        ),
      ),
  "a template with columns in it": (db) =>
    users(db)
      .select(({ users: u }: Loose) => ({ id: u.id, loud: sql`upper(${u.name})` }))
      .where(({ users: u }: Loose) => and(sql`${u.total.gt(1n)} IS TRUE`, u.total.lt(9n))),
  "a WITH query of the name of the table": (db) =>
    db
      .with("users", db.selectFrom("posts").select("id", "title"))
      .selectFrom("users")
      .select("title")
      .where(({ users: u }: Loose) => u.title.eq("a")),
  "a derived table": (db) =>
    db
      .selectFrom(users(db).select("id", "total").as("users"))
      .select("id")
      .where(({ users: u }: Loose) => u.total.eq(4n)),
  "a set operation": (db) =>
    users(db)
      .select("id")
      .where(({ users: u }: Loose) => u.total.eq(1n))
      .union(
        users(db)
          .select("id")
          .where(({ users: u }: Loose) => u.total.eq(2n)),
      ),
  "groups with a value": (db) =>
    users(db)
      .groupBy(({ users: u }: Loose) => [coalesce(u.name, "x")])
      .select(({ users: u }: Loose) => ({ name: coalesce(u.name, "x"), n: count() })),
  "rows as JSON": (db) =>
    users(db).select(({ users: u }: Loose) => ({
      id: u.id,
      posts: jsonArrayFrom(
        db
          .selectFrom("posts")
          .select("title")
          .where(({ posts }: Loose) => posts.userId.eq(u.id)),
      ),
    })),
  "a join, which keeps the qualifiers": (db) =>
    users(db)
      .innerJoin("posts", ({ users: u, posts }: Loose) => posts.userId.eq(u.id))
      .select(({ users: u }: Loose) => ({ id: u.id }))
      .where(({ users: u }: Loose) => u.total.eq(1n)),
  "an update": (db) =>
    db
      .update("users")
      .set(({ users: u }: Loose) => ({ total: 7n, name: u.name, settings: { a: 1 } }))
      .where(({ users: u }: Loose) => u.total.eq(6n)),
  "an update that returns the row": (db) =>
    db
      .update("users")
      .set({ total: 7n })
      .where(({ users: u }: Loose) => u.id.eq(6))
      .returningAll(),
  "a delete": (db) => db.deleteFrom("users").where(({ users: u }: Loose) => u.total.eq(6n)),
}

function outcome(compile: () => CompiledQuery): unknown {
  try {
    const query = compile()
    const info = statementInfoOf(query)
    return { query, facts: info?.facts, hidden: info?.sensitiveParams(query.params.length) }
  } catch (error) {
    return { error: String(error) }
  }
}

describe.each(names)("columns without their qualifier on %s", (name) => {
  const seen = { hooks: { "query:before": () => {} } }

  it.each(Object.entries(queries))("%s is as a hook would see it", (_title, query) => {
    for (const config of [{}, { normalize: false }, { inList: "array" }]) {
      expect(outcome(() => query(make(name, config)).toSQL())).toEqual(
        outcome(() => query(make(name, { ...config, ...seen })).toSQL()),
      )
    }
  })
})

describe("columns without their qualifier", () => {
  const pg = (title: string, config?: Loose): CompiledQuery =>
    queries[title]!(make("pg", config)).toSQL()

  it("stay qualified where the bare name could be another table's", () => {
    const { sql: correlated } = pg("a correlated subquery")
    expect(correlated).toContain('FROM "posts" WHERE ("userId" = "users"."id")')
    expect(correlated).toContain('AND ("total" = $1))')
    expect(pg("a template with columns in it")).toEqual({
      sql: 'SELECT "id" AS "id", upper("users"."name") AS "loud" FROM "users" WHERE ((("users"."total" > $1) IS TRUE) AND ("total" < $2))',
      params: ["1", "9"],
    })
  })

  it("leave the * of a RETURNING too", () => {
    expect(pg("an update that returns the row")).toEqual({
      sql: 'UPDATE "users" SET "total" = $1 WHERE ("id" = $2) RETURNING *',
      params: ["7", 6],
    })
  })

  it("give their values the cast a client needs", () => {
    const driver = (): unknown =>
      mockDriver("pg", { query: async () => [], execute: async () => ({ affected: 0 }) }, {
        castParams: true,
      } as Partial<DriverCapabilities>)
    for (const title of Object.keys(queries)) {
      const config = { driver: driver() }
      expect(outcome(() => pg(title, config))).toEqual(
        outcome(() => pg(title, { ...config, hooks: { "query:before": () => {} } })),
      )
    }
    expect(pg("a delete", { driver: driver() }).sql).toMatch(/WHERE \("total" = \$1::\w+\)$/)
  })

  it("reach hooks and plugins without it, in this order", () => {
    const nodes: [string, ASTNode][] = []
    const spy = (name: string): SumakPlugin => ({
      name,
      transformNode(node) {
        nodes.push([name, node])
        return node
      },
    })
    const query = (config: Loose): UpdateNode => {
      queries["an update"]!(make("pg", config)).toSQL()
      return nodes.at(-1)![1] as UpdateNode
    }
    const bare = { type: "column_ref", column: "total", table: undefined }
    expect(query({ plugins: [spy("a"), spy("b")] }).where).toMatchObject({ left: bare })
    const before = (ctx: { readonly node: ASTNode }): void => void nodes.push(["hook", ctx.node])
    expect(query({ plugins: [spy("a")], hooks: { "query:before": before } }).where).toMatchObject({
      left: bare,
    })
    expect(nodes.map(([name]) => name)).toEqual(["a", "b", "hook", "a"])
    expect(nodes.every(([, node]) => Object.isFrozen(node))).toBe(true)
  })

  it("are in the node of build() and leave the expression of the caller as it was", () => {
    const db = make("pg")
    let given: Loose
    const query = users(db)
      .select("id")
      .where(({ users: u }: Loose) => (given = u.id.eq(1)))
    query.toSQL()
    expect(given.node.left).toEqual({ type: "column_ref", column: "id", table: "users" })
    expect(query.build().where.left).toEqual({ type: "column_ref", column: "id", table: undefined })
    expect(Object.isFrozen(query.build().where)).toBe(true)
  })
})
