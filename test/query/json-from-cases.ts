import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { jsonArrayFrom, jsonObjectFrom } from "../../src/query/json-from.ts"
import {
  bigint,
  bytea,
  integer,
  json,
  numeric,
  real,
  serial,
  text,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

export const engines = {
  pg: pgDialect(),
  mysql: mysqlDialect(),
  mariadb: mysqlDialect({ flavor: "mariadb", version: "10.11" }),
  sqlite: sqliteDialect(),
  mssql: mssqlDialect(),
} as const satisfies Record<string, Dialect>

export type EngineName = keyof typeof engines

export const engineNames = Object.keys(engines) as EngineName[]

export const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      email: text().notNull(),
      managerId: integer(),
    },
    posts: {
      id: serial().primaryKey(),
      userId: integer().notNull(),
      title: text().notNull(),
    },
    comments: {
      id: serial().primaryKey(),
      postId: integer().notNull(),
      body: text(),
    },
    files: {
      id: bigint().primaryKey(),
      userId: integer().notNull(),
      size: numeric(20, 2),
      ratio: real(),
      raw: bytea(),
      meta: json<{ a: number }>(),
      chunks: bytea().array(),
    },
  },
  relations: ({ one, many }) => ({
    users: {
      posts: many("posts", { from: "id", to: "userId" }),
      manager: one("users", { from: "managerId", to: "id" }),
      reports: many("users", { from: "id", to: "managerId" }),
    },
    posts: {
      author: one("users", { from: "userId", to: "id" }),
      comments: many("comments", { from: "id", to: "postId" }),
    },
  }),
})

export const dbFor = (engine: EngineName, plugins: SumakPlugin[] = []) =>
  sumak({ dialect: engines[engine] as Dialect<"pg">, schema, plugins })

export type Db = ReturnType<typeof dbFor>

export const cases = {
  "an ordered array with a limit": (db: Db) =>
    db.selectFrom("users").select(({ users }) => ({
      id: users.id,
      posts: jsonArrayFrom(
        db
          .selectFrom("posts")
          .select("id", "title")
          .where(({ posts }) => posts.userId.eq(users.id).and(posts.title.neq("x")))
          .orderBy(({ posts }) => posts.id.desc())
          .limit(2),
      ),
    })),
  "an array without an order": (db: Db) =>
    db.selectFrom("users").select(({ users }) => ({
      posts: jsonArrayFrom(
        db
          .selectFrom("posts")
          .selectAll()
          .where(({ posts }) => posts.userId.eq(users.id)),
      ),
    })),
  "an object": (db: Db) =>
    db.selectFrom("posts").select(({ posts }) => ({
      author: jsonObjectFrom(
        db
          .selectFrom("users")
          .select("name")
          .where(({ users }) => users.id.eq(posts.userId))
          .orderBy("id"),
      ),
    })),
  "two levels": (db: Db) =>
    db.selectFrom("users").select(({ users }) => ({
      posts: jsonArrayFrom(
        db
          .selectFrom("posts")
          .select(({ posts }) => ({
            id: posts.id,
            comments: jsonArrayFrom(
              db
                .selectFrom("comments")
                .select("body")
                .where(({ comments }) => comments.postId.eq(posts.id))
                .orderBy("id")
                .limit(3),
            ),
          }))
          .where(({ posts }) => posts.userId.eq(users.id))
          .orderBy("title")
          .limit(2),
      ),
    })),
  "every shape": (db: Db) =>
    db.selectFrom("users").select(({ users }) => ({
      files: jsonArrayFrom(
        db
          .selectFrom("files")
          .select("id", "size", "ratio", "raw", "meta")
          .where(({ files }) => files.userId.eq(users.id))
          .orderBy("id"),
      ),
    })),
}
