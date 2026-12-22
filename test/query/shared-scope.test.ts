import { describe, expect, it } from "vitest"

import { UnknownAliasError, UnknownColumnError } from "../../src/errors.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { withComputed } from "../../src/schema/computed.ts"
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
    expect(new Set(seen).size).toBe(1)
  })

  it("is made for one statement when that has a second source, a CTE or another alias", () => {
    const seen: unknown[] = []
    const note = (tables: Loose): Loose => {
      seen.push(tables)
      return tables.users.id.gt(0)
    }
    db.selectFrom("users").where(note)
    db.selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
      .where(note)
    db.with("users", db.selectFrom("users").select("id")).selectFrom("users").where(note)
    db.with("users", db.selectFrom("users").select("id")).selectFrom("users").where(note)
    db.selectFrom("posts", "users").where(note)
    expect(new Set(seen).size).toBe(5)
  })

  it("is not changed for the next statement by a callback that writes to it", () => {
    db.selectFrom("users").where((tables: Loose) => {
      Reflect.set(tables, "posts", {})
      Reflect.defineProperty(tables, "extra", { value: 1, configurable: true })
      Reflect.setPrototypeOf(tables, { other: 1 })
      expect(Reflect.preventExtensions(tables)).toBe(false)
      return tables.users.id.gt(0)
    })
    db.selectFrom("users").where((tables: Loose) => {
      expect(Object.keys(tables)).toEqual(["users"])
      expect("posts" in tables).toBe(false)
      expect(Object.getPrototypeOf(tables)).toBeNull()
      expect(() => tables.extra).toThrow(UnknownAliasError)
      return tables.users.id.gt(0)
    })
  })

  it("has a computed field made for each statement", () => {
    let minimum = 1
    const computed = sumak({
      dialect: dialects.pg,
      schema: withComputed(schema, {
        users: ({ users }) => ({ adult: users.age.gt(minimum) }),
      }),
    })
    const params = () =>
      computed
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.adult.eq(true))
        .toSQL().params
    expect(params()).toEqual([1, true])
    minimum = 2
    expect(params()).toEqual([2, true])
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

  it("has the same columns in every statement, and nothing can change them", () => {
    const seen: Loose[] = []
    const note = (tables: Loose): Loose => {
      seen.push(tables.users.id)
      return tables.users.id.gt(0)
    }
    db.selectFrom("users").select("id").where(note).toSQL()
    db.deleteFrom("users").where(note).toSQL()
    expect(seen[1]).toBe(seen[0])
    expect(Object.isFrozen(seen[0])).toBe(true)
    expect(Object.isFrozen(seen[0].node)).toBe(true)
  })

  it("keeps the columns of two aliases of one table apart", () => {
    const pairs = db
      .selectFrom("users", "a")
      .innerJoin("users", "b", ({ a, b }) => a.id.lt(b.id))
      .select(({ a, b }) => ({ first: a.name, second: b.name }))
    expect(pairs.toSQL().sql).toBe(
      'SELECT "a"."name" AS "first", "b"."name" AS "second" FROM "users" AS "a" INNER JOIN "users" AS "b" ON ("a"."id" < "b"."id")',
    )
  })

  it("keeps the columns of two schemas with the same table apart", () => {
    const other = sumak({
      dialect: dialects.pg,
      schema: defineSchema({ tables: { users: { email: text() } } }),
    })
    db.selectFrom("users").select(({ users }) => ({ name: users.name }))
    expect(() =>
      other.selectFrom("users").select(({ users }: Loose) => ({ n: users.name })),
    ).toThrow(UnknownColumnError)
    expect(() => db.selectFrom("users").select(({ users }: Loose) => ({ e: users.email }))).toThrow(
      UnknownColumnError,
    )
  })

  it("gives a CTE that has the name of a table its own columns", () => {
    db.selectFrom("users").select(({ users }) => ({ name: users.name }))
    const narrowed = db
      .with("users", db.selectFrom("users").select("id"))
      .selectFrom("users") as Loose
    expect(() => narrowed.select(({ users }: Loose) => ({ name: users.name }))).toThrow(
      UnknownColumnError,
    )
  })

  it("holds for more aliases than are kept", () => {
    for (let i = 0; i < 150; i++) {
      const alias = `u${i}`
      const query = db.selectFrom("users", alias) as Loose
      expect(query.select((t: Loose) => ({ id: t[alias].id })).toSQL().sql).toBe(
        `SELECT "id" AS "id" FROM "users" AS "${alias}"`,
      )
    }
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
