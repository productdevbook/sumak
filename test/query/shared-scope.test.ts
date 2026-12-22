import { describe, expect, it } from "vitest"

import { UnknownAliasError, UnknownColumnError } from "../../src/errors.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { dialects } from "./fixture.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull(), age: integer() },
    posts: { id: serial().primaryKey(), userId: integer().notNull(), title: text().notNull() },
  },
})
const db = sumak({ dialect: dialects.pg, schema })

// oxlint-disable-next-line typescript/no-explicit-any
type Loose = any

describe("the scope a callback gets", () => {
  it("is made once for a chain that reads the same tables", () => {
    const seen: unknown[] = []
    const note = (tables: Loose): Loose => {
      seen.push(tables)
      return tables.users.id.gt(0)
    }
    db.selectFrom("users").select("id").where(note).where(note).having(note).toSQL()
    db.update("users").set({ name: "a" }).where(note).where(note).toSQL()
    db.deleteFrom("users").where(note).where(note).toSQL()
    expect(new Set(seen.slice(0, 3)).size).toBe(1)
    expect(new Set(seen.slice(3, 5)).size).toBe(1)
    expect(new Set(seen.slice(5, 7)).size).toBe(1)
    expect(new Set(seen).size).toBe(3)
  })

  it("gains the table of a join, and the query before it does not", () => {
    const base = db.selectFrom("users").where(({ users }) => users.age.gt(1))
    const joined = base
      .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
      .where(({ posts }) => posts.title.eq("a"))
      .select(({ users }) => ({ id: users.id }))
    expect(joined.toSQL().sql).toBe(
      'SELECT "users"."id" AS "id" FROM "users" INNER JOIN "posts" ON ("posts"."userId" = "users"."id") WHERE (("users"."age" > $1) AND ("posts"."title" = $2))',
    )
    expect(() => base.where((tables: Loose) => tables.posts.title.eq("a"))).toThrow(
      UnknownAliasError,
    )
  })

  it("gains the source of UPDATE ... FROM and DELETE ... USING", () => {
    const update = db
      .update("users")
      .set({ name: "a" })
      .where(({ users }) => users.id.gt(0))
      .from("posts")
      .where(({ users, posts }) => posts.userId.eq(users.id))
    expect(update.toSQL().sql).toContain('FROM "posts"')
    const remove = db
      .deleteFrom("users")
      .where(({ users }) => users.id.gt(0))
      .using("posts")
      .where(({ users, posts }) => posts.userId.eq(users.id))
    expect(remove.toSQL().sql).toContain('USING "posts"')
  })

  it("has the columns of a CTE added after a condition", () => {
    const query = db.selectFrom("users").where(({ users }) => users.id.gt(0))
    const narrowed = query.with("users", db.selectFrom("users").select("id")) as Loose
    expect(() => narrowed.where(({ users }: Loose) => users.name.eq("a"))).toThrow(
      UnknownColumnError,
    )
    expect(() => query.where(({ users }) => users.name.eq("a"))).not.toThrow()
  })
})
