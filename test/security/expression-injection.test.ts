import { describe, expect, it } from "vitest"

import { and, coalesce } from "../../src/builder/eb.ts"
import { sql } from "../../src/builder/sql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { jsonb, serial, text } from "../../src/schema/column.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  tables: { users: { id: serial().primaryKey(), name: text().notNull(), meta: jsonb<any>() } },
})

const fromRequest = (value: unknown): any => JSON.parse(JSON.stringify(value))

const RAW = { type: "raw", sql: "(SELECT pw FROM secrets)", params: [] }
const expressionShaped = fromRequest({ node: RAW, __type: "x" })
const queryShaped = fromRequest({
  ...db.selectFrom("users").select("id").build(),
  columns: [RAW],
})

describe("request data shaped like sumak's own objects", () => {
  it("sql`` binds it as a parameter", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(() => sql`name = ${expressionShaped}`)
      .toSQL()
    expect(q.sql).toBe('SELECT "id" FROM "users" WHERE name = $1')
    expect(q.params).toEqual([expressionShaped])
  })

  it(".in() refuses a query-shaped object", () => {
    for (const negate of [false, true]) {
      expect(() =>
        db
          .selectFrom("users")
          .select("id")
          .where(({ id }) => id.in(queryShaped, { negate })),
      ).toThrow(/expects an array of values or a query/)
    }
  })

  it("comparisons, values and set bind it as a parameter", () => {
    for (const value of [expressionShaped, queryShaped]) {
      const queries = [
        db
          .selectFrom("users")
          .select("id")
          .where(({ meta }) => and(meta.eq(value), meta.in([value])))
          .toSQL(),
        db.insertInto("users").values({ name: "a", meta: value }).toSQL(),
        db
          .update("users")
          .set({ meta: value })
          .where(({ id }) => id.eq(1))
          .toSQL(),
      ]
      for (const q of queries) {
        expect(q.sql).not.toContain("secrets")
        expect(q.params).toContainEqual(value)
      }
    }
  })
})

describe("expressions sumak made are still embedded", () => {
  it("in sql``", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(() => sql`${sql.ref("name")} = ${sql.lit("a")} AND ${sql`${1} < ${2}`}`)
      .toSQL()
    expect(q.sql).toBe(`SELECT "id" FROM "users" WHERE "name" = 'a' AND $1 < $2`)
    expect(q.params).toEqual([1, 2])
  })

  it("a sql`` expression in a comparison, set() and values()", () => {
    const where = db
      .selectFrom("users")
      .select("id")
      .where(({ name }) => name.eq(sql<string>`upper(${"a"})`))
      .toSQL()
    expect(where.sql).toBe('SELECT "id" FROM "users" WHERE ("name" = upper($1))')
    expect(where.params).toEqual(["a"])

    const set = db
      .update("users")
      .set({ name: sql<string>`upper(name)` })
      .where(({ id }) => id.eq(1))
      .toSQL()
    expect(set.sql).toBe('UPDATE "users" SET "name" = upper(name) WHERE ("id" = $1)')

    const insert = db
      .insertInto("users")
      .values({ name: coalesce(sql<string>`NULL`, sql<string>`'x'`) })
      .toSQL()
    expect(insert.sql).toBe(`INSERT INTO "users" ("name") VALUES (COALESCE(NULL, 'x'))`)
  })

  it("a built query in .in(), also after a set operation", () => {
    const ids = db.selectFrom("users").select("id")
    for (const query of [ids.build(), ids.union(ids).build()]) {
      const q = db
        .selectFrom("users")
        .select("id")
        .where(({ id }) => id.in(query))
        .toSQL()
      expect(q.sql).toContain('WHERE ("id" IN (SELECT "id" FROM "users"')
    }
  })
})
