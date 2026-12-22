import { eq, inArray } from "drizzle-orm"

import { d, k, s } from "./scenarios.ts"
import type { Result } from "./scenarios.ts"
import { posts, users } from "./schema-drizzle.ts"

/** A statement whose text is another one for every `n`: no library can have kept it. */
export interface FreshScenario {
  readonly name: string
  readonly sumak: (n: number) => Result
  readonly kysely: (n: number) => Result
  readonly drizzle: (n: number) => Result
}

const fromKysely = (query: {
  readonly sql: string
  readonly parameters: readonly unknown[]
}): Result => ({ sql: query.sql, params: query.parameters })

const IDS = [1, 2, 3, 4, 5]

export const freshScenarios: readonly FreshScenario[] = [
  {
    name: "fresh-select-where-eq",
    sumak: (n) =>
      s
        .selectFrom("users")
        .select(({ users }) => ({ [`id_${n}`]: users.id }))
        .where(({ users }) => users.id.eq(42))
        .toSQL(),
    kysely: (n) =>
      fromKysely(k.selectFrom("users").select(`id as id_${n}`).where("id", "=", 42).compile()),
    drizzle: (n) =>
      d
        .select({ [`id_${n}`]: users.id.as(`id_${n}`) })
        .from(users)
        .where(eq(users.id, 42))
        .toSQL(),
  },
  {
    name: "fresh-select-where-in",
    sumak: (n) =>
      s
        .selectFrom("users")
        .select(({ users }) => ({ [`id_${n}`]: users.id }))
        .where(({ users }) => users.id.in(IDS))
        .toSQL(),
    kysely: (n) =>
      fromKysely(k.selectFrom("users").select(`id as id_${n}`).where("id", "in", IDS).compile()),
    drizzle: (n) =>
      d
        .select({ [`id_${n}`]: users.id.as(`id_${n}`) })
        .from(users)
        .where(inArray(users.id, IDS))
        .toSQL(),
  },
  {
    name: "fresh-join-2-tables",
    sumak: (n) =>
      s
        .selectFrom("posts")
        .innerJoin("users", ({ posts, users }) => posts.authorId.eq(users.id))
        .select(({ posts, users }) => ({ [`title_${n}`]: posts.title, name: users.name }))
        .toSQL(),
    kysely: (n) =>
      fromKysely(
        k
          .selectFrom("posts")
          .innerJoin("users", "posts.authorId", "users.id")
          .select([`posts.title as title_${n}`, "users.name"])
          .compile(),
      ),
    drizzle: (n) =>
      d
        .select({ [`title_${n}`]: posts.title.as(`title_${n}`), name: users.name })
        .from(posts)
        .innerJoin(users, eq(posts.authorId, users.id))
        .toSQL(),
  },
  {
    name: "fresh-update-where",
    sumak: (n) =>
      s
        .update("users")
        .set({ name: "x" })
        .where(({ users }) => users.id.eq(1))
        .returning(({ users }) => ({ [`id_${n}`]: users.id }))
        .toSQL(),
    kysely: (n) =>
      fromKysely(
        k
          .updateTable("users")
          .set({ name: "x" })
          .where("id", "=", 1)
          .returning(`id as id_${n}`)
          .compile(),
      ),
    drizzle: (n) =>
      d
        .update(users)
        .set({ name: "x" })
        .where(eq(users.id, 1))
        .returning({ [`id_${n}`]: users.id.as(`id_${n}`) })
        .toSQL(),
  },
]
