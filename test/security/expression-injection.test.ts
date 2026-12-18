import { describe, expect, it } from "vitest"

import { defineSchema, jsonb, serial, sql, sumak, text } from "../../src/index.ts"
import * as pg from "../../src/pg.ts"

const db = sumak({
  dialect: pg.pgDialect(),
  schema: defineSchema({
    tables: { users: { id: serial().primaryKey(), name: text().notNull(), meta: jsonb<any>() } },
  }),
})
const untyped = db as any

const fromRequest = (value: unknown): any => JSON.parse(JSON.stringify(value))

const RAW = { type: "raw", sql: "(SELECT pw FROM secrets)", params: [] }
const query = { ...db.selectFrom("users").select("id").build(), columns: [RAW] }
const SHAPES: Record<string, any> = {
  expression: fromRequest({ node: RAW }),
  ordering: fromRequest({ node: RAW, expr: RAW, direction: "ASC", alias: "x" }),
  query: fromRequest(query),
  subquery: fromRequest({ node: { type: "subquery", query } }),
  node: fromRequest(RAW),
}

/** The SQL, or undefined when sumak refused the input, which is fine too. */
function sqlOf(build: () => { sql: string }): string | undefined {
  try {
    return build().sql
  } catch {
    return undefined
  }
}

const where = (f: (tables: any) => unknown): string | undefined =>
  sqlOf(() => untyped.selectFrom("users").select("id").where(f).toSQL())

function expressionMethods(): string[] {
  const names = new Set<string>()
  for (
    let p = Object.getPrototypeOf(sql.ref("x"));
    p !== Object.prototype;
    p = Object.getPrototypeOf(p)
  ) {
    for (const name of Object.getOwnPropertyNames(p)) if (name !== "constructor") names.add(name)
  }
  return [...names]
}

describe.each(Object.entries(SHAPES))("request data shaped like an %s", (_, evil) => {
  it("never reaches the SQL through an expression method", () => {
    const methods = expressionMethods()
    expect(methods).toContain("eq")
    for (const method of methods) {
      for (const args of [[evil], [[evil]], [evil, evil]]) {
        expect(where(({ users }) => users.meta[method](...args)) ?? "", method).not.toContain(
          "secrets",
        )
      }
    }
  })

  it("never reaches the SQL through a function", () => {
    for (const [name, fn] of Object.entries(pg) as [string, any][]) {
      if (name === "pgDialect" || typeof fn !== "function") continue
      for (const call of [
        (users: any) => fn(users.meta, evil),
        () => fn(evil),
        () => fn([evil]),
        () => fn({ a: evil }),
      ]) {
        expect(where(({ users }) => call(users)) ?? "", name).not.toContain("secrets")
      }
    }
  })

  it("never reaches the SQL through a query method", () => {
    const select = () => untyped.selectFrom("users").select("id")
    for (const method of [
      "where",
      "orWhere",
      "having",
      "orderBy",
      "groupBy",
      "select",
      "distinctOn",
      "limit",
      "offset",
    ]) {
      for (const arg of [evil, () => evil, () => [evil], () => ({ a: evil })]) {
        expect(sqlOf(() => select()[method](arg).toSQL()) ?? "", method).not.toContain("secrets")
      }
    }
    for (const build of [
      () => untyped.selectFrom(evil).selectAll().toSQL(),
      () =>
        select()
          .innerJoin(evil, () => sql`true`)
          .toSQL(),
      () =>
        select()
          .innerJoinLateral(
            () => evil,
            () => sql`true`,
          )
          .toSQL(),
      () => untyped.update("users").set({ name: "a" }).where(evil).toSQL(),
      () => untyped.deleteFrom("users").where(evil).toSQL(),
      () =>
        untyped
          .deleteFrom("users")
          .where(() => evil)
          .returning(() => ({ a: evil }))
          .toSQL(),
    ]) {
      expect(sqlOf(build) ?? "").not.toContain("secrets")
    }
  })

  it("is bound where a value is expected", () => {
    expect(() =>
      db
        .selectFrom("users")
        .select("id")
        .where(() => sql`meta = ${evil}`)
        .toSQL(),
    ).toThrow("unsupported type object")
    expect(() =>
      db
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.meta.eq(evil))
        .toSQL(),
    ).toThrow("unsupported type object")
    for (const q of [
      db.insertInto("users").values({ name: "a", meta: evil }).toSQL(),
      db.update("users").set({ meta: evil }).allRows().toSQL(),
    ]) {
      expect(q.sql).not.toContain("secrets")
      expect(q.params).toContainEqual(JSON.stringify(evil))
    }
  })
})

it("expressions sumak made are still embedded in sql``", () => {
  const q = db
    .selectFrom("users")
    .select("id")
    .where(() => sql`${sql.ref("name")} = ${sql.lit("a")} AND ${sql`${1} < ${2}`}`)
    .toSQL()
  expect(q.sql).toBe(`SELECT "id" FROM "users" WHERE "name" = 'a' AND $1 < $2`)
  expect(q.params).toEqual([1, 2])
})
