import { and, eq, fillPlaceholders, gt, ne, sql } from "drizzle-orm"

import { and as sand, placeholder } from "../../src/index.ts"
import { d, k, s } from "./scenarios.ts"
import type { Result } from "./scenarios.ts"
import { posts, users } from "./schema-drizzle.ts"

export interface PreparedArgs {
  readonly id: number
  readonly authorId: number
  readonly published: number
  readonly title: string
  readonly name: string
  readonly email: string
  readonly createdAt: Date
}

type Call = (args: PreparedArgs) => Result

/** One statement compiled once; a call puts the values of a request into it. */
export interface PreparedScenario {
  readonly name: string
  readonly sumak: () => Call
  readonly kysely: () => Call
  readonly drizzle: () => Call
}

export const PREPARED_ARGS: PreparedArgs = {
  id: 1,
  authorId: 7,
  published: 0,
  title: "",
  name: "ada",
  email: "ada@x.io",
  createdAt: new Date(0),
}

/** What drizzle's `execute(values)` does before it calls the driver. */
function fromDrizzle(prepared: { getQuery(): { sql: string; params: unknown[] } }): Call {
  const query = prepared.getQuery()
  return (args) => ({
    sql: query.sql,
    params: fillPlaceholders(query.params, args as unknown as Record<string, unknown>),
  })
}

/** kysely has no placeholders: the caller lists the values of a compiled query in their order. */
function fromKysely(
  compiled: { readonly sql: string },
  values: (args: PreparedArgs) => readonly unknown[],
): Call {
  return (args) => ({ sql: compiled.sql, params: values(args) })
}

export const preparedScenarios: PreparedScenario[] = [
  {
    name: "prepared-select-where-eq",
    sumak: () =>
      s
        .selectFrom("users")
        .select("id", "name")
        .where(({ users }) => users.id.eq(placeholder("id")))
        .toCompiled<{ id: number }>(),
    kysely: () =>
      fromKysely(
        k.selectFrom("users").select(["id", "name"]).where("id", "=", 0).compile(),
        ({ id }) => [id],
      ),
    drizzle: () =>
      fromDrizzle(
        d
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(eq(users.id, sql.placeholder("id")))
          .prepare("select_where_eq"),
      ),
  },
  {
    name: "prepared-select-where-deep-and",
    sumak: () =>
      s
        .selectFrom("posts")
        .selectAll()
        .where(({ posts }) =>
          sand(
            posts.authorId.eq(placeholder("authorId")),
            posts.published.gt(placeholder("published")),
            posts.title.neq(placeholder("title")),
            posts.body.neq(placeholder("name")),
            posts.id.gt(placeholder("id")),
          ),
        )
        .toCompiled<{
          authorId: number
          published: number
          title: string
          name: string
          id: number
        }>(),
    kysely: () =>
      fromKysely(
        k
          .selectFrom("posts")
          .selectAll()
          .where("authorId", "=", 0)
          .where("published", ">", 0)
          .where("title", "<>", "")
          .where("body", "<>", "")
          .where("id", ">", 0)
          .compile(),
        ({ authorId, published, title, name, id }) => [authorId, published, title, name, id],
      ),
    drizzle: () =>
      fromDrizzle(
        d
          .select()
          .from(posts)
          .where(
            and(
              eq(posts.authorId, sql.placeholder("authorId")),
              gt(posts.published, sql.placeholder("published")),
              ne(posts.title, sql.placeholder("title")),
              ne(posts.body, sql.placeholder("name")),
              gt(posts.id, sql.placeholder("id")),
            ),
          )
          .prepare("select_where_deep_and"),
      ),
  },
  {
    name: "prepared-insert-values",
    sumak: () =>
      s
        .insertInto("users")
        .values({
          id: placeholder("id"),
          name: placeholder("name"),
          email: placeholder("email"),
          createdAt: placeholder("createdAt"),
        })
        .toCompiled<{ id: number; name: string; email: string; createdAt: Date }>(),
    kysely: () =>
      fromKysely(
        k
          .insertInto("users")
          .values({ id: 0, name: "", email: "", createdAt: new Date(0) })
          .compile(),
        ({ id, name, email, createdAt }) => [id, name, email, createdAt],
      ),
    drizzle: () =>
      fromDrizzle(
        d
          .insert(users)
          .values({
            id: sql.placeholder("id"),
            name: sql.placeholder("name"),
            email: sql.placeholder("email"),
            createdAt: sql.placeholder("createdAt"),
          })
          .prepare("insert_values"),
      ),
  },
  {
    name: "prepared-update-where",
    sumak: () =>
      s
        .update("users")
        .set({ name: placeholder("name") })
        .where(({ users }) => users.id.eq(placeholder("id")))
        .toCompiled<{ name: string; id: number }>(),
    kysely: () =>
      fromKysely(
        k.updateTable("users").set({ name: "" }).where("id", "=", 0).compile(),
        ({ name, id }) => [name, id],
      ),
    drizzle: () =>
      fromDrizzle(
        d
          .update(users)
          .set({ name: sql.placeholder("name") })
          .where(eq(users.id, sql.placeholder("id")))
          .prepare("update_where"),
      ),
  },
]
