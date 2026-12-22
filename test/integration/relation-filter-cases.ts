import { expect } from "vitest"

import type { Dialect } from "../../src/dialect/types.ts"
import type { Driver } from "../../src/driver/types.ts"
import {
  and,
  multiTenant,
  relations,
  softDelete,
  UnsupportedDialectFeatureError,
} from "../../src/index.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { integer, timestamp, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    rf_users: {
      id: integer().primaryKey(),
      name: varchar(40).notNull(),
      managerId: integer(),
    },
    rf_posts: {
      id: integer().primaryKey(),
      userId: integer().notNull(),
      views: integer().notNull(),
      tenantId: integer().notNull(),
      deletedAt: timestamp(),
    },
    rf_comments: {
      id: integer().primaryKey(),
      postId: integer().notNull(),
      userId: integer().notNull(),
    },
  },
  relations: ({ one, many }) => ({
    rf_users: {
      posts: many("rf_posts", { from: "id", to: "userId" }),
      manager: one("rf_users", { from: "managerId", to: "id" }),
      reports: many("rf_users", { from: "id", to: "managerId" }),
    },
    rf_posts: { comments: many("rf_comments", { from: "id", to: "postId" }) },
    rf_comments: { author: one("rf_users", { from: "userId", to: "id" }) },
  }),
})

const { rf_users: ofUser, rf_posts: ofPost, rf_comments: ofComment } = relations(schema)

const TIMESTAMP = {
  pg: "timestamp",
  mysql: "datetime",
  sqlite: "text",
  mssql: "datetime2(3)",
} as const

/** The statements that make the tables the cases read. */
export function relationTables(dialect: keyof typeof TIMESTAMP): string[] {
  return [
    "DROP TABLE IF EXISTS rf_comments",
    "DROP TABLE IF EXISTS rf_posts",
    "DROP TABLE IF EXISTS rf_users",
    "CREATE TABLE rf_users (id int NOT NULL PRIMARY KEY, name varchar(40) NOT NULL, manager_id int)",
    `CREATE TABLE rf_posts (id int NOT NULL PRIMARY KEY, user_id int NOT NULL, views int NOT NULL, tenant_id int NOT NULL, deleted_at ${TIMESTAMP[dialect]})`,
    "CREATE TABLE rf_comments (id int NOT NULL PRIMARY KEY, post_id int NOT NULL, user_id int NOT NULL)",
    "INSERT INTO rf_users (id, name, manager_id) VALUES (1, 'ann', NULL), (2, 'bob', 1), (3, 'cat', 1), (4, 'dan', 2)",
    "INSERT INTO rf_posts (id, user_id, views, tenant_id, deleted_at) VALUES (10, 1, 500, 1, NULL), (11, 1, 5, 1, NULL), (12, 2, 7, 1, NULL), (13, 3, 900, 2, NULL), (14, 3, 800, 1, '2024-05-06 07:08:09')",
    "INSERT INTO rf_comments (id, post_id, user_id) VALUES (20, 10, 2), (21, 10, 1), (22, 12, 2)",
  ]
}

export interface RelationTarget {
  readonly dialect: Dialect
  readonly driver: Driver
}

const connect = (target: RelationTarget, plugins: SumakPlugin[] = []) =>
  sumak({ ...target, schema, plugins })

const idsOf = async (query: { many(): Promise<{ id: number }[]> }): Promise<number[]> =>
  (await query.many()).map((row) => row.id)

/** What each case reads from a database, the same on every one. */
export const RELATION_CASES: Readonly<Record<string, (target: RelationTarget) => Promise<void>>> = {
  "exists() and notExists() filter by the related rows": async (target) => {
    const users = connect(target).selectFrom("rf_users").select("id").orderBy("id")
    expect(await idsOf(users.where(({ rf_users: u }) => ofUser.posts.exists(u)))).toEqual([1, 2, 3])
    expect(await idsOf(users.where(({ rf_users: u }) => ofUser.posts.notExists(u)))).toEqual([4])
    expect(
      await idsOf(
        users.where(({ rf_users: u }) =>
          ofUser.posts.exists(u, ({ posts }) => posts.views.gt(100)),
        ),
      ),
    ).toEqual([1, 3])
    expect(
      await idsOf(
        users.where(({ rf_users: u }) =>
          ofUser.posts.notExists(u, ({ posts }) => posts.views.gt(100)),
        ),
      ),
    ).toEqual([2, 4])
  },

  "count() orders, compares and is a number": async (target) => {
    const db = connect(target)
    const rows = await db
      .selectFrom("rf_users")
      .select(({ rf_users: u }) => ({
        id: u.id,
        posts: ofUser.posts.count(u),
        popular: ofUser.posts.count(u, ({ posts }) => posts.views.gte(100)),
        leads: ofUser.reports.exists(u),
      }))
      .orderBy(({ rf_users: u }) => [ofUser.posts.count(u).desc(), u.id.asc()])
      .many()
    expect(rows).toEqual([
      { id: 1, posts: 2, popular: 1, leads: true },
      { id: 3, posts: 2, popular: 2, leads: false },
      { id: 2, posts: 1, popular: 0, leads: true },
      { id: 4, posts: 0, popular: 0, leads: false },
    ])
    const users = db.selectFrom("rf_users").select("id").orderBy("id")
    expect(await idsOf(users.where(({ rf_users: u }) => ofUser.posts.count(u).gte(2)))).toEqual([
      1, 3,
    ])
  },

  "a self relation goes up level by level": async (target) => {
    const users = connect(target).selectFrom("rf_users").select("id").orderBy("id")
    expect(
      await idsOf(
        users.where(({ rf_users: u }) =>
          ofUser.manager.exists(u, ({ manager }) => manager.name.eq("ann")),
        ),
      ),
    ).toEqual([2, 3])
    expect(
      await idsOf(
        users.where(({ rf_users: u }) =>
          ofUser.manager.exists(u, ({ manager }) =>
            ofUser.manager.exists(manager, ({ manager: top }) =>
              and(top.name.eq("ann"), manager.name.eq("bob"), top.id.neq(u.id)),
            ),
          ),
        ),
      ),
    ).toEqual([4])
    expect(
      await users.select(({ rf_users: u }) => ({ reports: ofUser.reports.count(u) })).many(),
    ).toEqual([
      { id: 1, reports: 2 },
      { id: 2, reports: 1 },
      { id: 3, reports: 0 },
      { id: 4, reports: 0 },
    ])
  },

  "nested relations read every level around them": async (target) => {
    const users = connect(target).selectFrom("rf_users").select("id").orderBy("id")
    const commentedOwnPost = users.where(({ rf_users: u }) =>
      ofUser.posts.exists(u, ({ posts }) =>
        ofPost.comments.exists(posts, ({ comments }) =>
          ofComment.author.exists(comments, ({ author }) => author.id.eq(u.id)),
        ),
      ),
    )
    expect(await idsOf(commentedOwnPost)).toEqual([1, 2])
  },

  "a joined table with the name of the relation stays apart": async (target) => {
    const beaten = connect(target)
      .selectFrom("rf_users")
      .innerJoin("rf_posts", "posts", ({ rf_users: u, posts }) => posts.userId.eq(u.id))
      .select(({ posts }) => ({ id: posts.id }))
      .where(({ rf_users: u, posts }) =>
        ofUser.posts.exists(u, ({ posts: other }) => other.views.gt(posts.views)),
      )
      .orderBy(({ posts }) => posts.id.asc())
    expect(await idsOf(beaten)).toEqual([11, 14])
  },

  "plugins filter the related rows": async (target) => {
    const users = connect(target, [
      multiTenant({ tables: ["rf_posts"], column: "tenantId", tenantId: 1 }),
      softDelete({ tables: ["rf_posts"], column: "deletedAt" }),
    ])
      .selectFrom("rf_users")
      .select("id")
      .orderBy("id")
    expect(await idsOf(users.where(({ rf_users: u }) => ofUser.posts.exists(u)))).toEqual([1, 2])
    expect(await idsOf(users.where(({ rf_users: u }) => ofUser.posts.notExists(u)))).toEqual([3, 4])
    expect(
      await users.select(({ rf_users: u }) => ({ posts: ofUser.posts.count(u) })).many(),
    ).toEqual([
      { id: 1, posts: 2 },
      { id: 2, posts: 1 },
      { id: 3, posts: 0 },
      { id: 4, posts: 0 },
    ])
  },

  "an update and a delete take the filter": async (target) => {
    const db = connect(target)
    await db
      .insertInto("rf_users")
      .values([
        { id: 5, name: "eve", managerId: null },
        { id: 6, name: "fay", managerId: null },
      ])
      .exec()
    await db.insertInto("rf_comments").values({ id: 23, postId: 11, userId: 5 }).exec()
    await db
      .update("rf_comments")
      .set({ userId: 6 })
      .where(({ rf_comments: c }) => ofComment.author.exists(c, ({ author }) => author.id.eq(5)))
      .exec()
    const moved = db
      .selectFrom("rf_comments")
      .select("id", "userId")
      .where(({ rf_comments: c }) => c.id.gte(22))
      .orderBy("id")
    expect(await moved.many()).toEqual([
      { id: 22, userId: 2 },
      { id: 23, userId: 6 },
    ])
    await db
      .deleteFrom("rf_users")
      .where(({ rf_users: u }) => and(u.id.gte(3), ofUser.posts.notExists(u)))
      .exec()
    expect(await idsOf(db.selectFrom("rf_users").select("id").orderBy("id"))).toEqual([1, 2, 3])
  },

  "a write reads its own table, except on MySQL": async (target) => {
    const db = connect(target)
    const rename = db
      .update("rf_users")
      .set({ name: "boss" })
      .where(({ rf_users: u }) => ofUser.reports.exists(u))
    const remove = db
      .deleteFrom("rf_users")
      .where(({ rf_users: u }) =>
        ofUser.manager.exists(u, ({ manager }) => manager.managerId.isNull()),
      )
    if (target.dialect.engine === "mysql") {
      expect(() => rename.toSQL()).toThrow(UnsupportedDialectFeatureError)
      expect(() => remove.toSQL()).toThrow(UnsupportedDialectFeatureError)
      return
    }
    const users = db.selectFrom("rf_users").select("id").orderBy("id")
    await rename.exec()
    expect(await idsOf(users.where(({ rf_users: u }) => u.name.eq("boss")))).toEqual([1, 2])
    await remove.exec()
    expect(await idsOf(users)).toEqual([1, 4])
  },
}
