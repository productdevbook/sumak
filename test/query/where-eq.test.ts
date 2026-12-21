import { describe, expect, expectTypeOf, it } from "vitest"

import {
  customType,
  defineSchema,
  EmptyQueryError,
  InvalidArgumentError,
  multiTenant,
  sumak,
  UnknownColumnError,
} from "../../src/index.ts"
import { dialects, makeDb } from "./fixture.ts"

const db = makeDb(dialects.pg)

const yesNo = customType<{ data: boolean }>({
  dataType: "text",
  codec: { name: "yes_no", encode: (v) => (v ? "yes" : "no"), decode: (v) => v === "yes" },
})

// oxlint-disable-next-line typescript/no-explicit-any
type Loose = any

describe("whereEq", () => {
  it("prints an equality per key and IS NULL for null, on every dialect", () => {
    const build = (d: typeof db) =>
      d.selectFrom("users").select("id").whereEq({ age: 3, email: null })
    const open = (d: unknown) => makeDb(d as typeof dialects.pg) as unknown as typeof db
    expect(build(open(dialects.pg)).toSQL()).toMatchObject({
      sql: 'SELECT "id" FROM "users" WHERE (("age" = $1) AND ("email" IS NULL))',
      params: [3],
    })
    expect(build(open(dialects.mysql)).toSQL().sql).toBe(
      "SELECT `id` FROM `users` WHERE ((`age` = ?) AND (`email` IS NULL))",
    )
    expect(build(open(dialects.sqlite)).toSQL().sql).toBe(
      'SELECT "id" FROM "users" WHERE (("age" = ?) AND ("email" IS NULL))',
    )
    expect(build(open(dialects.mssql)).toSQL().sql).toBe(
      "SELECT [id] FROM [users] WHERE (([age] = @p0) AND ([email] IS NULL))",
    )
  })

  it("works on update and delete, and is their WHERE", () => {
    expect(db.update("users").set({ active: false }).whereEq({ id: 1 }).toSQL()).toMatchObject({
      sql: 'UPDATE "users" SET "active" = $1 WHERE ("id" = $2)',
      params: [false, 1],
    })
    expect(db.deleteFrom("users").whereEq({ id: 1, name: "Ada" }).toSQL()).toMatchObject({
      sql: 'DELETE FROM "users" WHERE (("id" = $1) AND ("name" = $2))',
      params: [1, "Ada"],
    })
  })

  it("is joined with where() by AND", () => {
    expect(
      db
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.age.gt(18))
        .whereEq({ active: true })
        .toSQL().sql,
    ).toBe('SELECT "id" FROM "users" WHERE (("age" > $1) AND ("active" = $2))')
  })

  it("reads the target of a joined update or delete, and the FROM table under its alias", () => {
    expect(
      db
        .update("users")
        .from("posts")
        .set({ active: false })
        .where(({ users, posts }) => posts.userId.eq(users.id))
        .whereEq({ id: 1 })
        .toSQL().sql,
    ).toBe(
      'UPDATE "users" SET "active" = $1 FROM "posts" WHERE (("posts"."userId" = "users"."id") AND ("users"."id" = $2))',
    )
    expect(
      db
        .selectFrom("users", "u")
        .whereEq({ id: 1 })
        .innerJoin("posts", ({ u, posts }) => posts.userId.eq(u.id))
        .select("title")
        .toSQL().sql,
    ).toBe(
      'SELECT "title" FROM "users" AS "u" INNER JOIN "posts" ON ("posts"."userId" = "u"."id") WHERE ("u"."id" = $1)',
    )
  })

  it("filters a derived table and a CTE", () => {
    const latest = db.selectFrom("posts").select("userId", "title").as("latest")
    expect(db.selectFrom(latest).select("title").whereEq({ userId: 1 }).toSQL().sql).toBe(
      'SELECT "title" FROM (SELECT "userId", "title" FROM "posts") AS "latest" WHERE ("userId" = $1)',
    )
  })

  it("throws for undefined, and says what to do", () => {
    const status = undefined as Loose
    for (const run of [
      () => db.selectFrom("users").whereEq({ id: 1, name: status }),
      () => db.update("users").whereEq({ name: status }),
      () => db.deleteFrom("users").whereEq({ name: status }),
    ]) {
      expect(run).toThrow(InvalidArgumentError)
      expect(run).toThrow(/^whereEq: "name" is undefined; omit the key or pass null$/)
    }
  })

  it("throws for an empty object, an array and a value that is no object", () => {
    expect(() => db.deleteFrom("users").whereEq({})).toThrow(EmptyQueryError)
    for (const bad of [[], [1], null, "id", 1]) {
      expect(() => db.selectFrom("users").whereEq(bad as Loose)).toThrow(InvalidArgumentError)
    }
  })

  it("refuses an unknown key in types and at run time", () => {
    // @ts-expect-error agee is not a column
    const run = () => db.selectFrom("users").whereEq({ agee: 1 })
    expect(run).toThrow(UnknownColumnError)
    expect(run).toThrow('"agee" is not a column of "users". Did you mean "age"?')
    // @ts-expect-error agee is not a column
    expect(() => db.update("users").whereEq({ agee: 1 })).toThrow(UnknownColumnError)
    // @ts-expect-error agee is not a column
    expect(() => db.deleteFrom("users").whereEq({ agee: 1 })).toThrow(UnknownColumnError)
    // @ts-expect-error age is a number
    void (() => db.selectFrom("users").whereEq({ age: "3" }))
  })

  it("reads own keys only, and refuses a value that is not one of a column", () => {
    const inherited = Object.create({ id: 1 }) as { id: number }
    expect(() => db.deleteFrom("users").whereEq(inherited)).toThrow(EmptyQueryError)
    expect(() => db.selectFrom("users").whereEq(JSON.parse('{"__proto__":1}'))).toThrow(
      UnknownColumnError,
    )
    expect(() =>
      db
        .selectFrom("users")
        .select("id")
        .whereEq({ name: { neq: "x" } } as Loose)
        .toSQL(),
    ).toThrow("unsupported type object")
  })

  it("is refused in types after a join", () => {
    const joined = db
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
    // @ts-expect-error call whereEq() before the joins
    void (() => joined.whereEq({ id: 1 }))
  })

  it("keeps the row type", () => {
    const q = db.selectFrom("users").select("id").whereEq({ id: 1 })
    expectTypeOf(q.build).returns.not.toBeAny()
    expectTypeOf<(typeof q)["__row"]>().toEqualTypeOf<{ id: number }>()
  })

  it("encodes a value with the codec of its column", () => {
    const coded = sumak({
      dialect: dialects.pg,
      schema: defineSchema({
        tables: {
          t: { flag: yesNo() },
        },
      }),
    })
    expect(coded.selectFrom("t").select("flag").whereEq({ flag: true }).toSQL().params).toEqual([
      "yes",
    ])
  })

  it("keeps the filters of a plugin", () => {
    const scoped = makeDb(dialects.pg, [
      multiTenant({ tables: ["users"], column: "tenantId", tenantId: 7 }),
    ])
    expect(scoped.deleteFrom("users").whereEq({ id: 1 }).toSQL()).toMatchObject({
      sql: 'DELETE FROM "users" WHERE (("id" = $1) AND ("tenantId" = $2))',
      params: [1, 7],
    })
  })
})
