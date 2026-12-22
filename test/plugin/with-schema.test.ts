import { describe, expect, it } from "vitest"

import { col, eq, param } from "../../src/ast/expression.ts"
import type { ASTNode } from "../../src/ast/nodes.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { withSchema } from "../../src/plugin/factories.ts"
import { WithSchemaPlugin } from "../../src/plugin/with-schema.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { deleteNode, insertNode, selectNode, updateNode } from "../helpers/nodes.ts"

const pg = new PgPrinter()
const plugin = new WithSchemaPlugin("public")

function compile(node: ASTNode): string {
  const transformed = plugin.transformTree(node)
  return pg.print(transformed).sql
}

describe("WithSchemaPlugin", () => {
  it("adds schema to SELECT FROM", () => {
    const node = selectNode("users", "id")
    const sql = compile(node)
    expect(sql).toContain('"public"."users"')
  })

  it("adds schema to JOIN tables", () => {
    const node = {
      ...selectNode("users"),
      joins: [
        {
          type: "join" as const,
          joinType: "INNER" as const,
          table: { type: "table_ref" as const, name: "posts" },
          on: eq(col("users.id"), col("posts.user_id")),
        },
      ],
    }
    const sql = compile(node)
    expect(sql).toContain('"public"."users"')
    expect(sql).toContain('"public"."posts"')
  })

  it("adds schema to INSERT INTO", () => {
    const node = insertNode("users", ["name"], "Alice")
    const sql = compile(node)
    expect(sql).toContain('"public"."users"')
  })

  it("adds schema to UPDATE", () => {
    const node = { ...updateNode("users"), set: [{ column: "name", value: param(0, "Bob") }] }
    const sql = compile(node)
    expect(sql).toContain('"public"."users"')
  })

  it("adds schema to DELETE FROM", () => {
    const node = deleteNode("users")
    const sql = compile(node)
    expect(sql).toContain('"public"."users"')
  })

  it("does not override existing schema", () => {
    const node = {
      ...selectNode("users"),
      from: { type: "table_ref" as const, name: "users", schema: "custom" },
    }
    const sql = compile(node)
    expect(sql).toContain('"custom"."users"')
    expect(sql).not.toContain('"public"')
  })
})

describe("WithSchemaPlugin — MERGE support", () => {
  const db = sumak({
    dialect: pgDialect(),
    plugins: [withSchema("tenant_1")],
    schema: defineSchema({
      tables: {
        users: { id: serial().primaryKey(), name: text().notNull() },
        staging: { id: serial().primaryKey(), name: text().notNull() },
      },
    }),
  })

  it("qualifies both target and source tables in a MERGE", () => {
    const q = db
      .mergeInto("users")
      .using("staging", "s", ({ users, s }) => users.id.eq(s.id))
      .whenMatched()
      .update({ name: "x" })
      .toSQL()
    expect(q.sql).toContain('"tenant_1"."users"')
    expect(q.sql).toContain('"tenant_1"."staging"')
  })

  it("derives a sane alias when the caller omits `alias`", () => {
    // Without an alias the scoped mergeInto used to pass the
    // fully-qualified name (`"tenant_1.staging"`) through to
    // `Sumak.mergeInto`'s default alias fallback, which then emitted
    // a single broken identifier `"tenant_1.staging"` in the ON clause.
    // Now we derive the alias from the last segment of the source.
    const q = db
      .mergeInto("users")
      .using("staging", ({ users, staging }) => users.id.eq(staging.id))
      .whenMatched()
      .update({ name: "x" })
      .toSQL()
    expect(q.sql).toContain('"tenant_1"."staging"')
    // The alias is `staging` (the last segment), not `tenant_1.staging`.
    expect(q.sql).toContain('"staging"."id"')
    expect(q.sql).not.toContain('"tenant_1.staging"')
  })
})
