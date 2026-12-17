import { expect, it } from "vitest"

import { dialects, makeWrite } from "./write-fixture.ts"

const pg = makeWrite(dialects.pg)
const mysql = makeWrite(dialects.mysql)
const sqlite = makeWrite(dialects.sqlite)
const mssql = makeWrite(dialects.mssql)

function typeOnly(_check: () => void): void {}

const ann = { name: "Ann", age: 30, tenant_id: 1 }
const joinOn = ({ users, p }: { users: { id: unknown }; p: { user_id: unknown } }) => [users, p]
void joinOn

it("RETURNING / OUTPUT does not compile on MySQL", () => {
  typeOnly(() => {
    pg.w.insertInto("users").values(ann).returning("id")
    sqlite.w.insertInto("users").values(ann).returning("id")
    mssql.w.insertInto("users").values(ann).returning("id")
    mssql.w.update("users").set({ name: "x" }).allRows().returning("id")
    mssql.w.deleteFrom("users").allRows().returningAll()
    // @ts-expect-error RETURNING is not available on mysql
    mysql.w.insertInto("users").values(ann).returning("id")
    // @ts-expect-error RETURNING is not available on mysql
    mysql.w.insertInto("users").values(ann).returningAll()
    // @ts-expect-error RETURNING is not available on mysql
    mysql.w.update("users").set({ name: "x" }).allRows().returning("id")
    // @ts-expect-error RETURNING is not available on mysql
    mysql.w.deleteFrom("users").allRows().returning("id")
  })
  expect(true).toBe(true)
})

it("upsert compiles where the dialect has a form of it", () => {
  typeOnly(() => {
    pg.w.insertInto("users").values(ann).onConflict(["id"]).doNothing()
    sqlite.w.insertInto("users").values(ann).onConflict(["id"]).doNothing()
    mysql.w.insertInto("users").values(ann).onConflict(["id"]).doNothing()
    // @ts-expect-error ON CONFLICT is not available on mssql: use MERGE
    mssql.w.insertInto("users").values(ann).onConflict(["id"])
    // @ts-expect-error ON CONFLICT is not available on mssql: use MERGE
    mssql.w.insertInto("users").values(ann).onConflict()
  })
  expect(true).toBe(true)
})

it("a conflict target by constraint name is PostgreSQL only", () => {
  typeOnly(() => {
    pg.w.insertInto("users").values(ann).onConflict({ constraint: "c" }).doNothing()
    // @ts-expect-error ON CONFLICT ON CONSTRAINT is not available on sqlite
    sqlite.w.insertInto("users").values(ann).onConflict({ constraint: "c" })
    // @ts-expect-error ON CONFLICT ON CONSTRAINT is not available on mysql
    mysql.w.insertInto("users").values(ann).onConflict({ constraint: "c" })
  })
  expect(true).toBe(true)
})

it("INSERT OR IGNORE / REPLACE is SQLite only", () => {
  typeOnly(() => {
    sqlite.w.insertInto("users").values(ann).orIgnore()
    sqlite.w.insertInto("users").values(ann).orReplace()
    // @ts-expect-error INSERT OR IGNORE is not available on pg
    pg.w.insertInto("users").values(ann).orIgnore()
    // @ts-expect-error INSERT OR REPLACE is not available on mysql
    mysql.w.insertInto("users").values(ann).orReplace()
    // @ts-expect-error INSERT OR IGNORE is not available on mssql
    mssql.w.insertInto("users").values(ann).orIgnore()
  })
  expect(true).toBe(true)
})

it("OVERRIDING ... VALUE is PostgreSQL only", () => {
  typeOnly(() => {
    pg.w.insertInto("users").values(ann).overridingSystemValue()
    pg.w.insertInto("users").values(ann).overridingUserValue()
    // @ts-expect-error OVERRIDING SYSTEM VALUE is not available on mysql
    mysql.w.insertInto("users").values(ann).overridingSystemValue()
    // @ts-expect-error OVERRIDING USER VALUE is not available on sqlite
    sqlite.w.insertInto("users").values(ann).overridingUserValue()
  })
  expect(true).toBe(true)
})

it("DEFAULT VALUES compiles on every dialect", () => {
  typeOnly(() => {
    pg.w.insertInto("users").defaultValues()
    sqlite.w.insertInto("users").defaultValues()
    mssql.w.insertInto("users").defaultValues()
    mysql.w.insertInto("users").defaultValues()
  })
  expect(true).toBe(true)
})

it("DELETE ORDER BY / LIMIT is MySQL and SQLite only", () => {
  typeOnly(() => {
    mysql.w.deleteFrom("users").orderBy("age").limit(1)
    sqlite.w.deleteFrom("users").orderBy("age", "DESC").limit(1)
    // @ts-expect-error DELETE ... LIMIT is not available on pg
    pg.w.deleteFrom("users").limit(1)
    // @ts-expect-error DELETE ... ORDER BY is not available on mssql
    mssql.w.deleteFrom("users").orderBy("age")
  })
  expect(true).toBe(true)
})

it("UPDATE ORDER BY / LIMIT is MySQL and SQLite only", () => {
  typeOnly(() => {
    mysql.w.update("users").set({ name: "x" }).allRows().orderBy("age").limit(1)
    sqlite.w.update("users").set({ name: "x" }).allRows().orderBy("age").limit(1)
    // @ts-expect-error UPDATE ... LIMIT is not available on pg
    pg.w.update("users").set({ name: "x" }).allRows().limit(1)
    // @ts-expect-error UPDATE ... ORDER BY is not available on mssql
    mssql.w.update("users").set({ name: "x" }).allRows().orderBy("age")
  })
  expect(true).toBe(true)
})

it("UPDATE ... FROM exists everywhere but MySQL, joins need FROM except on MySQL", () => {
  typeOnly(() => {
    pg.w.update("users").from("posts", "p")
    sqlite.w.update("users").from("posts", "p")
    mssql.w.update("users").from("posts", "p")
    // @ts-expect-error UPDATE ... FROM is not available on mysql
    mysql.w.update("users").from("posts", "p")

    mysql.w.update("users").innerJoin("posts", "p", ({ p, users }) => p.user_id.eq(users.id))
    pg.w
      .update("users")
      .from("posts", "p")
      .innerJoin("staging", "s", ({ p, s }) => s.name.eq(p.title))
    // @ts-expect-error UPDATE JOIN on pg needs .from(table) first
    pg.w.update("users").innerJoin("posts", "p", ({ p, users }) => p.user_id.eq(users.id))
    // @ts-expect-error UPDATE JOIN on mssql needs .from(table) first
    mssql.w.update("users").leftJoin("posts", "p", ({ p, users }) => p.user_id.eq(users.id))
  })
  expect(true).toBe(true)
})

it("DELETE ... USING is PostgreSQL only, DELETE ... JOIN is MySQL and SQL Server", () => {
  typeOnly(() => {
    pg.w.deleteFrom("users").using("posts", "p")
    // @ts-expect-error DELETE ... USING is not available on mysql
    mysql.w.deleteFrom("users").using("posts", "p")
    // @ts-expect-error DELETE ... USING is not available on sqlite
    sqlite.w.deleteFrom("users").using("posts", "p")

    mysql.w.deleteFrom("users").innerJoin("posts", "p", ({ p, users }) => p.user_id.eq(users.id))
    mssql.w.deleteFrom("users").leftJoin("posts", "p", ({ p, users }) => p.user_id.eq(users.id))
    // @ts-expect-error DELETE ... JOIN is not available on pg
    pg.w.deleteFrom("users").innerJoin("posts", "p", ({ p, users }) => p.user_id.eq(users.id))
    // @ts-expect-error DELETE ... JOIN is not available on sqlite
    sqlite.w.deleteFrom("users").innerJoin("posts", "p", ({ p, users }) => p.user_id.eq(users.id))
  })
  expect(true).toBe(true)
})

it("MERGE is PostgreSQL and SQL Server only", () => {
  typeOnly(() => {
    pg.w.mergeInto("users")
    mssql.w.mergeInto("users")
    // @ts-expect-error MERGE is not available on mysql
    mysql.w.mergeInto("users")
    // @ts-expect-error MERGE is not available on sqlite
    sqlite.w.mergeInto("users")
  })
  expect(true).toBe(true)
})

it("RETURNING on soft delete follows the same gate", () => {
  typeOnly(() => {
    pg.w.softDelete("users").returning("id")
    mssql.w.restore("users").returning("id")
    // @ts-expect-error RETURNING is not available on mysql
    mysql.w.softDelete("users").returning("id")
  })
  expect(true).toBe(true)
})
