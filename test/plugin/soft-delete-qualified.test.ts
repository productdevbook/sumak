import { describe, expect, it } from "vitest"

import { param } from "../../src/ast/expression.ts"
import { createUpdateNode } from "../../src/ast/nodes.ts"
import type { TableRefNode } from "../../src/ast/nodes.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { softDelete } from "../../src/plugin/factories.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  plugins: [softDelete({ tables: ["users", "posts"] })],
  schema: defineSchema({
    tables: {
      users: { id: serial().primaryKey(), name: text(), deleted_at: timestamp() },
      posts: { id: serial().primaryKey(), user_id: integer().notNull(), deleted_at: timestamp() },
      plans: { id: serial().primaryKey(), user_id: integer().notNull() },
    },
  }),
})

const t = (name: string, alias?: string): TableRefNode => ({ type: "table_ref", name, alias })
const update = (extra: object) => ({
  ...createUpdateNode(t("users")),
  set: [{ column: "name", value: param(0, "x") }],
  allRows: true,
  ...extra,
})

describe("softDelete qualifies its predicate once more than one table is in scope", () => {
  it("two soft-deleted tables no longer share an ambiguous deleted_at", () => {
    const q = db
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => users.id.eq(posts.user_id))
      .selectAll("users")
      .toSQL()
    expect(q.sql).toBe(
      'SELECT "users".* FROM "users" INNER JOIN "posts" ON (("users"."id" = "posts"."user_id") AND ("posts"."deleted_at" IS NULL)) WHERE ("users"."deleted_at" IS NULL)',
    )
  })

  it("a soft-deleted FROM beside an unlisted JOIN is qualified", () => {
    const q = db
      .selectFrom("users")
      .innerJoin("plans", ({ users, plans }) => users.id.eq(plans.user_id))
      .selectAll("users")
      .toSQL()
    expect(q.sql).toBe(
      'SELECT "users".* FROM "users" INNER JOIN "plans" ON ("users"."id" = "plans"."user_id") WHERE ("users"."deleted_at" IS NULL)',
    )
  })

  it("a soft-deleted JOIN is qualified by its own name", () => {
    const q = db
      .selectFrom("plans")
      .innerJoin("users", ({ users, plans }) => users.id.eq(plans.user_id))
      .selectAll("plans")
      .toSQL()
    expect(q.sql).toBe(
      'SELECT "plans".* FROM "plans" INNER JOIN "users" ON (("users"."id" = "plans"."user_id") AND ("users"."deleted_at" IS NULL))',
    )
  })

  it("onlyDeleted() qualifies the inverted predicate", () => {
    const q = db
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => users.id.eq(posts.user_id))
      .onlyDeleted()
      .selectAll("users")
      .toSQL()
    expect(q.sql).toContain('WHERE ("users"."deleted_at" IS NOT NULL)')
  })

  it("a LEFT JOIN filters the joined table in ON", () => {
    const q = db
      .selectFrom("users")
      .leftJoin("posts", ({ users, posts }) => users.id.eq(posts.user_id))
      .selectAll("users")
      .toSQL()
    expect(q.sql).toBe(
      'SELECT "users".* FROM "users" LEFT JOIN "posts" ON (("users"."id" = "posts"."user_id") AND ("posts"."deleted_at" IS NULL)) WHERE ("users"."deleted_at" IS NULL)',
    )
  })

  it("a single table keeps the unqualified predicate", () => {
    expect(db.selectFrom("users").selectAll().toSQL().sql).toBe(
      'SELECT * FROM "users" WHERE ("deleted_at" IS NULL)',
    )
    expect(db.compile(update({})).sql).toBe(
      'UPDATE "users" SET "name" = $1 WHERE ("deleted_at" IS NULL)',
    )
  })

  it("UPDATE ... FROM qualifies the target and the FROM table", () => {
    expect(db.compile(update({ from: t("posts") })).sql).toBe(
      'UPDATE "users" SET "name" = $1 FROM "posts" WHERE (("users"."deleted_at" IS NULL) AND ("posts"."deleted_at" IS NULL))',
    )
  })

  it("UPDATE with an aliased target qualifies by the alias", () => {
    expect(db.compile(update({ table: t("users", "u"), from: t("posts") })).sql).toBe(
      'UPDATE "users" AS "u" SET "name" = $1 FROM "posts" WHERE (("u"."deleted_at" IS NULL) AND ("posts"."deleted_at" IS NULL))',
    )
  })
})
