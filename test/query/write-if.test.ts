import { describe, expect, it } from "vitest"

import { dialects, makeWrite, roots } from "./write-fixture.ts"

const w = roots.pg
const sqlite = makeWrite(dialects.sqlite).w

describe("$if on writes", () => {
  it("changes an UPDATE only when the condition holds", () => {
    const build = (onlyAdults: boolean) =>
      w
        .update("users")
        .set({ name: "x" })
        .where(({ users }) => users.id.eq(1))
        .$if(onlyAdults, (q) => q.where(({ users }) => users.age.gte(18)))
        .toSQL()
    expect(build(true)).toEqual({
      sql: 'UPDATE "users" SET "name" = $1 WHERE (("id" = $2) AND ("age" >= $3))',
      params: ["x", 1, 18],
    })
    expect(build(false)).toEqual({
      sql: 'UPDATE "users" SET "name" = $1 WHERE ("id" = $2)',
      params: ["x", 1],
    })
  })

  it("changes a DELETE only when the condition holds", () => {
    const build = (onlyInactive: boolean) =>
      w
        .deleteFrom("users")
        .where(({ users }) => users.id.eq(1))
        .$if(onlyInactive, (q) => q.where(({ users }) => users.active.eq(false)))
        .toSQL().sql
    expect(build(true)).toBe('DELETE FROM "users" WHERE (("id" = $1) AND ("active" = $2))')
    expect(build(false)).toBe('DELETE FROM "users" WHERE ("id" = $1)')
  })

  it("changes an INSERT only when the condition holds", () => {
    const build = (ignore: boolean) =>
      sqlite
        .insertInto("notes")
        .values({ body: "a" })
        .$if(ignore, (q) => q.orIgnore())
        .toSQL().sql
    expect(build(true)).toBe('INSERT OR IGNORE INTO "notes" ("body") VALUES (?)')
    expect(build(false)).toBe('INSERT INTO "notes" ("body") VALUES (?)')
  })

  it("refuses a change of the returned row, which the condition would make uncertain", () => {
    const base = w.update("users").set({ name: "x" }).allRows()
    // @ts-expect-error returning() inside $if
    base.$if(true, (q) => q.returning("id"))
  })
})

describe("conditions that may be NULL", () => {
  it("a nullable boolean expression is a predicate", () => {
    const q = w
      .deleteFrom("users")
      .where(({ users }) => users.email.isNull().cast<boolean | null>("boolean"))
      .toSQL()
    expect(q.sql).toBe('DELETE FROM "users" WHERE CAST(("email" IS NULL) AS boolean)')
  })
})
