import { describe, expect, it } from "vitest"

import { placeholder } from "../../src/builder/compiled.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { StatementInfo, describeStatement, statementInfoOf } from "../../src/driver/statement.ts"
import type { QueryEvent } from "../../src/driver/types.ts"
import { serial, text, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"
import { selectNode } from "../helpers/nodes.ts"

const info = (table: string) => new StatementInfo(selectNode(table))

describe("describeStatement", () => {
  it("returns the same object, and nothing that reads its properties sees the info", () => {
    const query = { sql: "SELECT 1", params: [] }
    const described = describeStatement(query, info("users"))
    expect(described).toBe(query)
    expect(statementInfoOf(described)?.facts.table).toBe("users")
    expect(Reflect.ownKeys(described)).toEqual(["sql", "params"])
    expect(described).toStrictEqual({ sql: "SELECT 1", params: [] })
    expect(statementInfoOf({ ...described })).toBeUndefined()
  })

  it("replaces the info of a statement that has one", () => {
    const query = describeStatement({ sql: "SELECT 1", params: [] }, info("users"))
    expect(statementInfoOf(describeStatement(query, info("posts")))?.facts.table).toBe("posts")
  })

  it("copies a frozen query", () => {
    const query = Object.freeze({ sql: "SELECT 1", params: [] })
    const described = describeStatement(query, info("users"))
    expect(described).not.toBe(query)
    expect(described).toEqual(query)
    expect(statementInfoOf(described)?.facts.table).toBe("users")
    expect(statementInfoOf(query)).toBeUndefined()
  })

  it("leaves a query alone without info", () => {
    const query = { sql: "SELECT 1", params: [] }
    expect(describeStatement(query, undefined)).toBe(query)
    expect(statementInfoOf(query)).toBeUndefined()
  })
})

describe("what a compiled query returns", () => {
  it("is a new plain object at every call, with its own parameters and its info", () => {
    const db = sumak({
      dialect: mssqlDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey(), name: varchar(40) } } }),
    })
    const byName = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.name.eq(placeholder("name")))
      .toCompiled<{ name: string }>()
    const ann = byName({ name: "Ann" })
    const bob = byName({ name: "Bob" })
    expect(bob).not.toBe(ann)
    expect([ann.params, bob.params]).toEqual([["Ann"], ["Bob"]])
    expect(Reflect.ownKeys(ann)).toEqual(["sql", "params", "paramTypes"])
    expect(Object.getPrototypeOf(ann)).toBe(Object.prototype)
    expect(statementInfoOf(ann)?.facts).toMatchObject({ operation: "SELECT", table: "users" })
    expect(statementInfoOf(bob)?.facts).toMatchObject({ operation: "SELECT", table: "users" })
  })
})

describe("the events of a compiled query", () => {
  it("name its operation and table and hide the sensitive parameter at every call", async () => {
    const events: QueryEvent[] = []
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: {
          users: {
            id: serial().primaryKey(),
            name: text().notNull(),
            token: text().notNull().sensitive(),
          },
        },
      }),
      driver: mockDriver("pg", {
        query: async () => [{ id: 1 }],
        execute: async () => ({ affected: 1 }),
      }),
      onQuery: (event) => events.push(event),
    })
    const find = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.name.eq(placeholder("name")))
      .where(({ users }) => users.token.eq(placeholder("token")))
      .toCompiled<{ name: string; token: string }>()
    await find.many({ name: "Ada", token: "a" })
    await find.many({ name: "Bob", token: "b" })
    await find.first({ name: "Cem", token: "c" })
    const starts = events.filter((event) => event.phase === "start")
    expect(starts).toHaveLength(3)
    for (const event of starts) {
      expect(event).toMatchObject({ operation: "SELECT", table: "users", tables: ["users"] })
      expect(event.sensitiveParams).toContain(1)
      expect(event.sensitiveParams).not.toContain(0)
    }
  })
})
