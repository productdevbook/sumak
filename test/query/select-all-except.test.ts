import { describe, expect, expectTypeOf, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { EmptyQueryError, InvalidQueryError, UnknownColumnError } from "../../src/errors.ts"
import { multiTenant, softDelete } from "../../src/index.ts"
import type { InferRow } from "../../src/index.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  casing: "snake_case",
  schemas: ["auth"],
  tables: {
    users: {
      id: serial().primaryKey(),
      fullName: text().notNull(),
      password: text().notNull(),
      salt: text(),
      tenantId: integer().notNull(),
      deletedAt: timestamp(),
    },
    "auth.keys": { id: serial().primaryKey(), secret: text().notNull() },
    posts: { id: serial().primaryKey(), userId: integer().notNull() },
  },
})
const db = sumak({ dialect: pgDialect(), schema })

describe("selectAllExcept()", () => {
  it("lists the other columns in schema order, under their database names, on every dialect", () => {
    const sql = (dialect: Parameters<typeof sumak>[0]["dialect"]) =>
      sumak({ dialect, schema }).selectFrom("users").selectAllExcept("salt", "password").toSQL().sql
    expect(sql(pgDialect())).toBe(
      'SELECT "id", "full_name" AS "fullName", "tenant_id" AS "tenantId", "deleted_at" AS "deletedAt" FROM "users"',
    )
    expect(sql(sqliteDialect())).toBe(
      'SELECT "id", "full_name" AS "fullName", "tenant_id" AS "tenantId", "deleted_at" AS "deletedAt" FROM "users"',
    )
    expect(sql(mysqlDialect())).toBe(
      "SELECT `id`, `full_name` AS `fullName`, `tenant_id` AS `tenantId`, `deleted_at` AS `deletedAt` FROM `users`",
    )
    expect(sql(mssqlDialect())).toBe(
      "SELECT [id], [full_name] AS [fullName], [tenant_id] AS [tenantId], [deleted_at] AS [deletedAt] FROM [users]",
    )
  })

  it("leaves the columns out of the row type", () => {
    const q = db.selectFrom("users").selectAllExcept("password", "salt")
    expectTypeOf<InferRow<typeof q>>().toEqualTypeOf<{
      id: number
      fullName: string
      tenantId: number
      deletedAt: Date | null
    }>()
  })

  it("adds to the select list and works with an alias, a schema name and a later join", () => {
    expect(
      db
        .selectFrom("users", "u")
        .selectAllExcept("password", "salt", "tenantId", "deletedAt")
        .innerJoin("posts", ({ u, posts }) => posts.userId.eq(u.id))
        .select(({ posts }) => ({ post: posts.id }))
        .toSQL().sql,
    ).toBe(
      'SELECT "u"."id", "u"."full_name" AS "fullName", "posts"."id" AS "post" FROM "users" AS "u" INNER JOIN "posts" ON ("posts"."user_id" = "u"."id")',
    )
    expect(db.selectFrom("auth.keys").selectAllExcept("secret").toSQL().sql).toBe(
      'SELECT "id" FROM "auth"."keys"',
    )
  })

  it("keeps the row filters of the plugins", () => {
    const scoped = sumak({
      dialect: pgDialect(),
      schema,
      plugins: [
        multiTenant({ tables: ["users"], column: "tenantId", tenantId: 7 }),
        softDelete({ tables: ["users"], column: "deletedAt" }),
      ],
    })
    const { sql, params } = scoped
      .selectFrom("users")
      .selectAllExcept("password", "salt", "tenantId", "deletedAt")
      .toSQL()
    expect(sql).toContain('"tenant_id" = $1')
    expect(sql).toContain('"deleted_at" IS NULL')
    expect(params).toEqual([7])
  })

  it("refuses an unknown column, an empty list and a source with no fixed columns", () => {
    const q = db.selectFrom("users")
    // @ts-expect-error not a column of users
    expect(() => q.selectAllExcept("nope")).toThrow(UnknownColumnError)
    expect(() => db.selectFrom("auth.keys").selectAllExcept("id", "secret")).toThrow(
      EmptyQueryError,
    )
    const named = db.selectFrom("users").select("id", "salt").as("u")
    expect(() => db.selectFrom(named).selectAllExcept("salt")).toThrow(InvalidQueryError)
    const shadowed = db
      .with("users", db.selectFrom("posts").select("id", "userId"))
      .selectFrom("users")
    expect(() => shadowed.selectAllExcept("id")).toThrow(InvalidQueryError)
  })

  it("is a type error after a join", () => {
    const joined = db
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
    // @ts-expect-error call it before the joins
    joined.selectAllExcept("salt")
  })
})
