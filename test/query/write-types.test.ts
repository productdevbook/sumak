import { describe, expect, expectTypeOf, it } from "vitest"

import { softDelete } from "../../src/plugin/factories.ts"
import { column, val } from "../../src/query/expression.ts"
import type { Expression } from "../../src/query/expression.ts"
import { dialects, makeWrite } from "./write-fixture.ts"

const pg = makeWrite(dialects.pg)
const mysql = makeWrite(dialects.mysql)

function typeOnly(_check: () => void): void {}

type RowsOf<Q extends { many(...args: never[]): Promise<unknown[]> }> = Awaited<
  ReturnType<Q["many"]>
>[number]

const ann = { name: "Ann", age: 30, tenant_id: 1 }

describe("INSERT row types", () => {
  it("requires the columns that have no default and are not nullable", () => {
    typeOnly(() => {
      pg.w.insertInto("users").values(ann)
      pg.w.insertInto("users").values({ ...ann, email: "a@x.io", role: "admin", active: false })
      // @ts-expect-error name, age and tenant_id are required
      pg.w.insertInto("users").values({})
      // @ts-expect-error tenant_id is required
      pg.w.insertInto("users").values({ name: "Ann", age: 30 })
      // @ts-expect-error age is required
      pg.w.insertInto("users").values([ann, { name: "Bob", tenant_id: 1 }])
    })
    expect(true).toBe(true)
  })

  it("rejects an unknown column and a wrong value type", () => {
    typeOnly(() => {
      // @ts-expect-error nickname is not a column
      pg.w.insertInto("users").values({ ...ann, nickname: "x" })
      // @ts-expect-error age is a number
      pg.w.insertInto("users").values({ ...ann, age: "30" })
      // @ts-expect-error name is not nullable
      pg.w.insertInto("users").values({ ...ann, name: null })
      pg.w.insertInto("users").values({ ...ann, email: null })
    })
    expect(true).toBe(true)
  })

  it("generated columns cannot be written", () => {
    typeOnly(() => {
      pg.w.insertInto("ledger").values({ price: 2, qty: 3 })
      // @ts-expect-error total is GENERATED ALWAYS
      pg.w.insertInto("ledger").values({ price: 2, qty: 3, total: 6 })
      // @ts-expect-error total is GENERATED ALWAYS
      pg.w.update("ledger").set({ total: 6 }).allRows()
    })
    expect(true).toBe(true)
  })

  it("values accept an expression of the column's type", () => {
    typeOnly(() => {
      pg.w.insertInto("users").values({ ...ann, name: val("Ann") })
      // @ts-expect-error a number expression is not a string
      pg.w.insertInto("users").values({ ...ann, name: val(1) })
      // @ts-expect-error a nullable expression does not fit a NOT NULL column
      pg.w.insertInto("users").values({ ...ann, name: column<string | null>("x") })
    })
    expect(true).toBe(true)
  })

  it("an INSERT ... SELECT must select the columns it lists, of fitting types", () => {
    typeOnly(() => {
      const ok = pg.q
        .selectFrom("staging")
        .select("name", "age")
        .select({ tenant_id: val(1) })
      pg.w.insertInto("users").fromSelect(["name", "age", "tenant_id"], ok)

      const missing = pg.q.selectFrom("staging").select("name", "age")
      // @ts-expect-error tenant_id is required and not in the column list
      pg.w.insertInto("users").fromSelect(["name", "age"], missing)

      const extra = pg.q.selectFrom("staging").select("name", "age", "email")
      // @ts-expect-error the query selects email, which is not in the list
      pg.w.insertInto("users").fromSelect(["name", "age", "tenant_id"], extra)

      const wrong = pg.q
        .selectFrom("staging")
        .select("name")
        .select({ age: val("x"), tenant_id: val(1) })
      // @ts-expect-error age is selected as a string
      pg.w.insertInto("users").fromSelect(["name", "age", "tenant_id"], wrong)

      // @ts-expect-error nickname is not a column
      pg.w.insertInto("users").fromSelect(["nickname"], ok)
    })
    expect(true).toBe(true)
  })
})

describe("returning rows", () => {
  it("the row holds exactly what was returned", () => {
    const names = pg.w.insertInto("users").values(ann).returning("id", "name")
    expectTypeOf<RowsOf<typeof names>>().toEqualTypeOf<{ id: number; name: string }>()

    const nullable = pg.w.insertInto("users").values(ann).returning("email")
    expectTypeOf<RowsOf<typeof nullable>>().toEqualTypeOf<{ email: string | null }>()

    const callback = pg.w
      .update("users")
      .set({ name: "Bea" })
      .allRows()
      .returning(({ users }) => ({ who: users.name, next: users.age.add(1) }))
    expectTypeOf<RowsOf<typeof callback>>().toEqualTypeOf<{ who: string; next: number }>()

    const piled = pg.w
      .deleteFrom("users")
      .allRows()
      .returning("id")
      .returning(({ users }) => ({ ident: users.name }))
    expectTypeOf<RowsOf<typeof piled>>().toEqualTypeOf<{ id: number; ident: string }>()

    const all = pg.w.insertInto("posts").values({ user_id: 1, title: "t" }).returningAll()
    expectTypeOf<RowsOf<typeof all>>().toEqualTypeOf<{
      id: number
      user_id: number
      title: string
      views: number
      tenant_id: number | null
      deleted_at: Date | null
    }>()
  })

  it("an aliased item keeps its type", () => {
    const aliased = pg.w
      .insertInto("users")
      .values(ann)
      .returning(column<string>("x").as("renamed"))
    expectTypeOf<RowsOf<typeof aliased>>().toEqualTypeOf<{ renamed: string }>()
  })

  it("returning a column that does not exist is an error", () => {
    typeOnly(() => {
      // @ts-expect-error nickname is not a column
      pg.w.insertInto("users").values(ann).returning("nickname")
      const insert = pg.w.insertInto("users").values(ann)
      // @ts-expect-error posts is not in this statement
      insert.returning(({ posts }) => ({ x: posts.id }))
    })
    expect(true).toBe(true)
  })

  it("many, one and first exist only after returning, exec always", () => {
    typeOnly(() => {
      const plain = pg.w.insertInto("users").values(ann)
      void plain.exec()
      // @ts-expect-error many() needs .returning(...) first
      void plain.many()
      // @ts-expect-error one() needs .returning(...) first
      void plain.one()
      // @ts-expect-error first() needs .returning(...) first
      void plain.first()

      const returning = plain.returning("id")
      void returning.exec()
      expectTypeOf(returning.many()).toEqualTypeOf<Promise<{ id: number }[]>>()
      expectTypeOf(returning.one()).toEqualTypeOf<Promise<{ id: number }>>()
      expectTypeOf(returning.first()).toEqualTypeOf<Promise<{ id: number } | null>>()

      // @ts-expect-error many() needs .returning(...) first
      void pg.w.update("users").set({ name: "x" }).allRows().many()
      // @ts-expect-error many() needs .returning(...) first
      void pg.w.deleteFrom("users").allRows().many()
    })
    expect(true).toBe(true)
  })
})

describe("UPDATE and DELETE scope", () => {
  it("set takes values or a callback over the tables, typed per column", () => {
    typeOnly(() => {
      pg.w.update("users").set({ name: "Bea" })
      pg.w.update("users").set(({ users }) => ({ age: users.age.add(1) }))
      // @ts-expect-error age is a number
      pg.w.update("users").set({ age: "x" })
      // @ts-expect-error nickname is not a column
      pg.w.update("users").set({ nickname: "x" })
      // @ts-expect-error name is not nullable
      pg.w.update("users").set({ name: null })
      pg.w.update("users").set({ email: null })
      // @ts-expect-error a nullable expression does not fit a NOT NULL column
      pg.w.update("users").set(({ users }) => ({ name: users.email }))
    })
    expect(true).toBe(true)
  })

  it("from adds a table to the scope, an alias renames it", () => {
    typeOnly(() => {
      pg.w
        .update("users")
        .from("posts", "p")
        .set(({ p }) => ({ name: p.title }))
        .where(({ users, p }) => p.user_id.eq(users.id))
      const renamed = pg.w.update("users").from("posts", "p")
      // @ts-expect-error posts was renamed to p
      renamed.where(({ posts }) => posts.id.eq(1))
      // @ts-expect-error users is already in scope
      pg.w.update("users").from("posts", "users")
      // @ts-expect-error posts is not in scope before from()
      pg.w.update("users").where(({ posts }) => posts.id.eq(1))
    })
    expect(true).toBe(true)
  })

  it("the null-extended side of a LEFT JOIN is nullable", () => {
    typeOnly(() => {
      mysql.w
        .update("users")
        .leftJoin("posts", "p", ({ users, p }) => p.user_id.eq(users.id))
        // @ts-expect-error p.title may be NULL and name is NOT NULL
        .set(({ p }) => ({ name: p.title }))

      const ok = mysql.w
        .update("users")
        .leftJoin("posts", "p", ({ users, p }) => p.user_id.eq(users.id))
        .set(({ p }) => ({ email: p.title }))
        .where(({ p }) => p.id.isNull())
      void ok
    })
    expect(true).toBe(true)
  })

  it("where takes only boolean expressions", () => {
    typeOnly(() => {
      const update = pg.w.update("users").set({ name: "x" })
      // @ts-expect-error a number is not a predicate
      update.where(({ users }) => users.age)
      // @ts-expect-error a number is not a predicate
      pg.w.deleteFrom("users").where(({ users }) => users.age)
    })
    expect(true).toBe(true)
  })
})

describe("upsert", () => {
  it("doUpdate sees the table and excluded, typed like the table", () => {
    typeOnly(() => {
      pg.w
        .insertInto("users")
        .values(ann)
        .onConflict(["id"])
        .doUpdate(({ users, excluded }) => {
          expectTypeOf(users.age).toEqualTypeOf<Expression<number>>()
          expectTypeOf(excluded.email).toEqualTypeOf<Expression<string | null>>()
          return { name: excluded.name, age: users.age.add(1) }
        })
      // @ts-expect-error nickname is not a column
      pg.w.insertInto("users").values(ann).onConflict(["id"]).doUpdate({ nickname: "x" })
      // @ts-expect-error the target must name columns of the table
      pg.w.insertInto("users").values(ann).onConflict(["nickname"])
      // @ts-expect-error a target with no columns is not a target
      pg.w.insertInto("users").values(ann).onConflict([])
    })
    expect(true).toBe(true)
  })

  it("without a target only doNothing is available", () => {
    typeOnly(() => {
      pg.w.insertInto("users").values(ann).onConflict().doNothing()
      // @ts-expect-error doUpdate() needs a conflict target
      pg.w.insertInto("users").values(ann).onConflict().doUpdate({ name: "x" })
    })
    expect(true).toBe(true)
  })

  it("the generated table is not writable through doUpdate", () => {
    typeOnly(() => {
      const conflict = pg.w.insertInto("ledger").values({ price: 1, qty: 1 }).onConflict(["id"])
      // @ts-expect-error total is GENERATED ALWAYS
      conflict.doUpdate({ total: 1 })
    })
    expect(true).toBe(true)
  })
})

describe("MERGE scope", () => {
  const base = pg.w
    .mergeInto("users")
    .using("staging", "s", ({ users, s }) => s.email.eq(users.email))

  it("matched sees both tables, not matched only the source, by source only the target", () => {
    typeOnly(() => {
      base.whenMatched().update(({ users, s }) => ({ name: s.name, age: users.age.add(1) }))
      base.whenNotMatched().insert(({ s }) => ({ name: s.name, age: s.age, tenant_id: 1 }))
      base.whenNotMatchedBySource().update(({ users }) => ({ age: users.age.sub(1) }))
      // @ts-expect-error the target row does not exist when nothing matched
      base.whenNotMatched().insert(({ users }) => ({ name: users.name, age: 1, tenant_id: 1 }))
      // @ts-expect-error the source row does not exist when nothing matched it
      base.whenNotMatchedBySource().update(({ s }) => ({ name: s.name }))
      // @ts-expect-error the condition of NOT MATCHED sees the source only
      base.whenNotMatched(({ users }) => users.id.eq(1))
    })
    expect(true).toBe(true)
  })

  it("a MERGE insert enforces the required columns, an update the writable ones", () => {
    typeOnly(() => {
      // @ts-expect-error age and tenant_id are required
      base.whenNotMatched().insert({ name: "x" })
      // @ts-expect-error nickname is not a column
      base.whenMatched().update({ nickname: "x" })
    })
    expect(true).toBe(true)
  })

  it("the source may be a derived table with its own row type", () => {
    typeOnly(() => {
      const derived = pg.q.selectFrom("staging").select("email", "name").as("d")
      pg.w
        .mergeInto("users")
        .using(derived, ({ users, d }) => d.email.eq(users.email))
        .whenMatched()
        .update(({ d }) => ({ name: d.name }))
    })
    expect(true).toBe(true)
  })

  it("returning on MERGE types the target row", () => {
    const merged = base
      .whenMatched()
      .delete()
      .returning("id")
      .returning(({ users }) => ({ mail: users.email }))
    expectTypeOf<RowsOf<typeof merged>>().toEqualTypeOf<{ id: number; mail: string | null }>()

    typeOnly(() => {
      // @ts-expect-error email is a column of both tables: name the table
      base.whenMatched().delete().returning("email")
    })
  })
})

describe("soft delete", () => {
  const sd = makeWrite(dialects.pg, [softDelete({ tables: ["users"] })])

  it("returns typed rows and keeps where over the table's columns", () => {
    const deleted = sd.w
      .softDelete("users")
      .where(({ users }) => users.id.eq(1))
      .returning("id", "deleted_at")
    expectTypeOf<RowsOf<typeof deleted>>().toEqualTypeOf<{
      id: number
      deleted_at: Date | null
    }>()
    typeOnly(() => {
      // @ts-expect-error posts is not in scope
      sd.w.softDelete("users").where(({ posts }) => posts.id.eq(1))
      // @ts-expect-error nickname is not a column
      sd.w.restore("users").returning("nickname")
    })
  })
})
