import { describe, expect, it } from "vitest"

import { param } from "../../src/ast/expression.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import { AllRowsError } from "../../src/errors.ts"
import { multiTenant, optimisticLock, softDelete } from "../../src/plugin/factories.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { and, not, or } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"
import { createDeleteNode } from "../helpers/nodes.ts"
import { dialects, makeDb } from "./write-fixture.ts"

type Name = keyof typeof dialects

const NAMES = Object.keys(dialects) as Name[]
const TABLE: Record<Name, string> = {
  pg: '"users"',
  mysql: "`users`",
  sqlite: '"users"',
  mssql: "[users]",
}
const tenant = () => [multiTenant({ tables: ["users"], tenantId: 7 })]
const lock = () => [optimisticLock({ tables: ["users"], currentVersion: 3 })]
const soft = () => [softDelete({ tables: ["users"] })]
const message = (verb: string, name: Name) =>
  `${verb} ${TABLE[name]} has no WHERE after compilation; call .allRows() to write every row`

describe.each(NAMES)("writing every row needs allRows() on %s", (name) => {
  const db = (plugins: SumakPlugin[] = []) => makeDb(dialects[name] as Dialect<SQLDialect>, plugins)

  it("no where", () => {
    expect(() => db().deleteFrom("users").toSQL()).toThrow(
      new AllRowsError({ statement: "DELETE", table: TABLE[name] }),
    )
    expect(() => db().update("users").set({ active: false }).toSQL()).toThrow(
      new AllRowsError({ statement: "UPDATE", table: TABLE[name] }),
    )
  })

  it("a where that is constant TRUE", () => {
    const predicates = [
      () => and(),
      () => and(and(), and()),
      () => not(or()),
      () => sql<boolean>`true`,
      () => sql<boolean>`(1 = 1)`,
    ]
    for (const predicate of predicates) {
      expect(() => db().deleteFrom("users").where(predicate).toSQL()).toThrow(
        message("DELETE FROM", name),
      )
      expect(() => db().update("users").set({ active: false }).where(predicate).toSQL()).toThrow(
        message("UPDATE", name),
      )
    }
  })

  it("a predicate a plugin added does not count", () => {
    expect(() => db(tenant()).deleteFrom("users").toSQL()).toThrow(message("DELETE FROM", name))
    expect(() => db(lock()).update("users").set({ active: false }).toSQL()).toThrow(
      message("UPDATE", name),
    )
    expect(() => db(soft()).update("users").set({ active: false }).toSQL()).toThrow(
      message("UPDATE", name),
    )
    expect(() => db(soft()).softDelete("users").toSQL()).toThrow(message("UPDATE", name))
    expect(() =>
      db([...tenant(), ...soft()])
        .restore("users")
        .toSQL(),
    ).toThrow(message("UPDATE", name))
  })

  it("EXPLAIN of such a statement", () => {
    expect(() => db().deleteFrom("users").explain().toSQL()).toThrow(message("DELETE FROM", name))
  })

  it("a filter of the statement's own is enough", () => {
    for (const plugins of [[], tenant(), soft()]) {
      const q = db(plugins)
        .deleteFrom("users")
        .where(({ users }) => users.id.eq(1))
        .toSQL()
      expect(q.params[0]).toBe(1)
    }
    const locked = db(lock())
      .update("users")
      .set({ active: false })
      .where(({ users }) => users.id.eq(1))
      .toSQL()
    expect(locked.params).toEqual([name === "sqlite" ? 0 : false, 1, 3])
  })

  it("allRows() compiles", () => {
    expect(db().deleteFrom("users").allRows().toSQL()).toEqual({
      sql: `DELETE FROM ${TABLE[name]}`,
      params: [],
    })
    expect(
      db()
        .deleteFrom("users")
        .where(() => and())
        .allRows()
        .toSQL().params,
    ).toEqual([])
    expect(db(tenant()).deleteFrom("users").allRows().toSQL().params).toEqual([7])
    expect(db(soft()).restore("users").allRows().toSQL().params).toEqual([])
  })

  it("holds without normalisation", () => {
    const exact = sumak({
      dialect: dialects[name] as Dialect<SQLDialect>,
      schema: db().definition,
      plugins: tenant(),
      normalize: false,
    })
    expect(() =>
      exact
        .deleteFrom("users")
        .where(() => and())
        .toSQL(),
    ).toThrow(message("DELETE FROM", name))
  })
})

it("a where that a hook adds counts as the statement's own", () => {
  const db = makeDb(dialects.pg)
  db.hook("delete:before", (ctx) => ({
    ...ctx.node,
    where: {
      type: "binary_op",
      op: "=",
      left: { type: "column_ref", column: "id" },
      right: param(0, 4),
    },
  }))
  expect(db.deleteFrom("users").toSQL()).toEqual({
    sql: 'DELETE FROM "users" WHERE ("id" = $1)',
    params: [4],
  })
})

it("a hand-built node is guarded, with its schema in the message", () => {
  const db = makeDb(dialects.pg)
  const node = createDeleteNode({ type: "table_ref", name: "users", schema: "app" })
  expect(() => db.compile(node)).toThrow('DELETE FROM "app"."users" has no WHERE')
  expect(db.compile({ ...node, allRows: true }).sql).toBe('DELETE FROM "app"."users"')
})

it("a plugin that rewrites the author's predicate does not hide it", () => {
  const rewrite: SumakPlugin = {
    name: "rewrite",
    transformNode: (node) =>
      node.type === "delete" && node.where?.type === "binary_op"
        ? { ...node, where: { ...node.where, op: ">=" } }
        : node,
  }
  const q = makeDb(dialects.pg, [rewrite])
    .deleteFrom("users")
    .where(({ users }) => users.id.eq(1))
    .toSQL()
  expect(q.sql).toBe('DELETE FROM "users" WHERE ("id" >= $1)')
})

describe("DELETE without WHERE requires explicit .allRows()", () => {
  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({
      tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
    }),
  })

  it("throws a helpful error when .where() is omitted", () => {
    expect(() => db.deleteFrom("users").toSQL()).toThrow(/has no WHERE after compilation/)
  })

  it(".allRows() opts in and emits the full-table DELETE", () => {
    const q = db.deleteFrom("users").allRows().toSQL()
    expect(q.sql).toBe('DELETE FROM "users"')
  })

  it(".where(...).toSQL() still works without .allRows()", () => {
    const q = db
      .deleteFrom("users")
      .where(({ users }) => users.id.eq(1))
      .toSQL()
    expect(q.sql).toContain("WHERE")
  })
})
