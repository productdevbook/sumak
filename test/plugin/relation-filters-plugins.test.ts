import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { describe, expect, it } from "vitest"

import type { Driver } from "../../src/driver/types.ts"
import { RowScopeError } from "../../src/errors.ts"
import {
  caslAuthz,
  dataMasking,
  ForbiddenByCaslError,
  multiTenant,
  or,
  relations,
  softDelete,
  sumak,
} from "../../src/index.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { CompiledQuery } from "../../src/types.ts"
import { mockDriver } from "../helpers/driver.ts"
import { engineNames, engines } from "../query/json-from-cases.ts"
import type { EngineName } from "../query/json-from-cases.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), email: text().notNull() },
    posts: {
      id: serial().primaryKey(),
      userId: integer().notNull(),
      parentId: integer(),
      email: text(),
      tenant_id: integer(),
      deleted_at: timestamp(),
    },
    comments: {
      id: serial().primaryKey(),
      postId: integer().notNull(),
      tenant_id: integer(),
      deleted_at: timestamp(),
    },
  },
  relations: ({ many }) => ({
    users: { posts: many("posts", { from: "id", to: "userId" }) },
    posts: {
      comments: many("comments", { from: "id", to: "postId" }),
      replies: many("posts", { from: "id", to: "parentId" }),
    },
  }),
})
const related = relations(schema)

const dbWith = (plugins: SumakPlugin[], engine: EngineName = "pg", driver?: Driver) =>
  sumak({
    dialect: engines[engine] as (typeof engines)["pg"],
    schema,
    plugins,
    ...(driver ? { driver } : {}),
  })

type Db = ReturnType<typeof dbWith>

interface Form {
  toSQL(): CompiledQuery
  toCompiled(): (params: Record<string, unknown>) => { readonly params: readonly unknown[] }
}

const forms: Record<string, (db: Db) => Form> = {
  "exists()": (db: Db) =>
    db
      .selectFrom("users")
      .select("id")
      .where(({ users }) =>
        related.users.posts.exists(users, ({ posts }) => related.posts.comments.exists(posts)),
      ),
  "notExists()": (db: Db) =>
    db
      .selectFrom("users")
      .select("id")
      .where(({ users }) =>
        related.users.posts.notExists(users, ({ posts }) =>
          related.posts.comments.notExists(posts),
        ),
      ),
  "count() in the select list": (db: Db) =>
    db.selectFrom("users").select(({ users }) => ({
      posts: related.users.posts.count(users, ({ posts }) =>
        related.posts.comments.count(posts).gt(0),
      ),
    })),
  "count() in ORDER BY": (db: Db) =>
    db
      .selectFrom("users")
      .select("id")
      .orderBy(({ users }) =>
        related.users.posts
          .count(users, ({ posts }) => related.posts.comments.exists(posts))
          .desc(),
      ),
  "exists() inside or()": (db: Db) =>
    db
      .selectFrom("users")
      .select("id")
      .where(({ users }) =>
        or(
          users.email.eq("x"),
          related.users.posts.exists(users, ({ posts }) =>
            or(posts.email.eq("x"), related.posts.comments.exists(posts)),
          ),
        ),
      ),
  "an update": (db: Db) =>
    db
      .update("users")
      .set({ email: "x" })
      .where(({ users }) =>
        related.users.posts.exists(users, ({ posts }) => related.posts.comments.exists(posts)),
      ),
  "a delete": (db: Db) =>
    db
      .deleteFrom("users")
      .where(({ users }) =>
        related.users.posts.exists(users, ({ posts }) => related.posts.comments.exists(posts)),
      ),
}

const cases = engineNames.flatMap((engine) =>
  Object.entries(forms).map(([form, query]) => ({ engine, form, query })),
)
const times = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0

describe("row scoping inside a relation filter", () => {
  it.each(cases)("multiTenant filters every level of $form on $engine", ({ engine, query }) => {
    const plugin = multiTenant({ tables: ["posts", "comments"], tenantId: () => 7 })
    const { sql, params } = query(dbWith([plugin], engine)).toSQL()
    expect(times(sql, /tenant_id.{1,3}= /g)).toBe(2)
    expect(params.filter((value) => value === 7)).toHaveLength(2)
  })

  it.each(cases)(
    "a compiled $form reads the tenant at each call on $engine",
    ({ engine, query }) => {
      let tenant = 7
      const plugin = multiTenant({ tables: ["posts", "comments"], tenantId: () => tenant })
      const compiled = query(dbWith([plugin], engine)).toCompiled()
      expect(compiled({}).params.filter((value) => value === 7)).toHaveLength(2)
      tenant = 8
      expect(compiled({}).params.filter((value) => value === 8)).toHaveLength(2)
      expect(compiled({}).params).not.toContain(7)
    },
  )

  it("filters both levels of a self relation, each by its own columns", () => {
    const { sql } = dbWith([
      multiTenant({ tables: ["posts"], tenantId: () => 7 }),
      softDelete({ tables: ["posts"] }),
    ])
      .selectFrom("posts")
      .select("id")
      .where(({ posts }) => related.posts.replies.exists(posts))
      .toSQL()
    expect(sql).toBe(
      'SELECT "id" FROM "posts" WHERE (((EXISTS (SELECT 1 FROM "posts" AS "replies_1" WHERE ((("replies_1"."parentId" = "posts"."id") AND ("tenant_id" = $1)) AND ("deleted_at" IS NULL)))) AND ("tenant_id" = $2)) AND ("deleted_at" IS NULL))',
    )
  })

  it.each(Object.entries(forms))("multiTenant without a tenant id refuses %s", (_form, query) => {
    const plugin = multiTenant({ tables: ["posts"], tenantId: () => undefined })
    expect(() => query(dbWith([plugin])).toSQL()).toThrow(RowScopeError)
  })

  it.each(cases)("softDelete filters every level of $form on $engine", ({ engine, query }) => {
    const { sql } = query(dbWith([softDelete({ tables: ["posts", "comments"] })], engine)).toSQL()
    expect(times(sql, /deleted_at.{1,2} IS NULL/g)).toBe(2)
  })

  it.each(cases)("caslAuthz filters every level of $form on $engine", ({ engine, query }) => {
    const { can, build } = new AbilityBuilder(createMongoAbility)
    can("read", "Post", { userId: 42 })
    can("read", "Comment", { id: 43 })
    const plugin = caslAuthz({
      ability: build(),
      subjects: { posts: "Post", comments: "Comment" },
    })
    const { params } = query(dbWith([plugin], engine)).toSQL()
    expect(params).toEqual(expect.arrayContaining([42, 43]))
  })

  it.each(Object.entries(forms))("caslAuthz without a rule refuses %s", (_form, query) => {
    const { can, build } = new AbilityBuilder(createMongoAbility)
    can("read", "Post")
    const plugin = caslAuthz({
      ability: build(),
      subjects: { posts: "Post", comments: "Comment" },
    })
    expect(() => query(dbWith([plugin])).toSQL()).toThrow(ForbiddenByCaslError)
  })

  it("binds the filter to the related table", () => {
    const { sql } = dbWith([multiTenant({ tables: ["posts"], tenantId: () => 7 })])
      .selectFrom("users")
      .select("id")
      .where(({ users }) => related.users.posts.exists(users))
      .toSQL()
    expect(sql).toBe(
      'SELECT "id" FROM "users" WHERE (EXISTS (SELECT 1 FROM "posts" AS "posts_1" WHERE (("posts_1"."userId" = "users"."id") AND ("tenant_id" = $1))))',
    )
  })
})

describe("dataMasking and a relation filter", () => {
  it("masks the columns of the row and leaves the count and the answer", async () => {
    const driver = mockDriver("pg", {
      query: async () => [{ email: "ann@x.com", posts: "2", some: true }],
      execute: async () => ({ affected: 0 }),
    })
    const db = dbWith([dataMasking({ rules: [{ column: "email", mask: "email" }] })], "pg", driver)
    const rows = await db
      .selectFrom("users")
      .select(({ users }) => ({
        email: users.email,
        posts: related.users.posts.count(users, ({ posts }) => posts.email.eq("a@x.com")),
        some: related.users.posts.exists(users, ({ posts }) => posts.email.eq("a@x.com")),
      }))
      .many()
    expect(rows).toEqual([{ email: "an***@x.com", posts: 2, some: true }])
  })
})
