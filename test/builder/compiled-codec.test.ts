import { describe, expect, it } from "vitest"

import { placeholder } from "../../src/builder/compiled.ts"
import { InvalidParameterError } from "../../src/errors.ts"
import { bigint, boolean, date, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { dialects } from "../query/fixture.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      active: boolean().notNull(),
      createdAt: timestamp(),
      born: date(),
      big: bigint(),
    },
  },
})

const dbOf = (name: keyof typeof dialects) => sumak({ dialect: dialects[name], schema })

describe("a compiled query fills a placeholder through the column's codec", () => {
  it.each([
    ["pg", true, "1970-01-01T00:00:00.000Z"],
    ["mysql", true, "1970-01-01 00:00:00.000"],
    ["sqlite", 1, "1970-01-01T00:00:00.000Z"],
    ["mssql", true, "1970-01-01T00:00:00.000"],
  ] as const)("on %s", (name, flag, at) => {
    const query = dbOf(name)
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.active.eq(placeholder("flag") as never))
      .where(({ users }) => users.createdAt.gt(placeholder("since") as never))
      .where(({ users }) => users.big.eq(placeholder("big") as never))
      .toCompiled<{ flag: boolean; since: Date; big: bigint }>()
    const first = query({ flag: true, since: new Date(0), big: 9007199254740993n })
    expect(first.params).toEqual([flag, at, "9007199254740993"])
    const second = query({ flag: false, since: new Date(1), big: 5n })
    expect(second.params[0]).toBe(name === "sqlite" ? 0 : false)
    expect(second.sql).toBe(first.sql)
  })

  it("covers the general path of more than four slots", () => {
    const query = dbOf("sqlite")
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.active.eq(placeholder("a") as never))
      .where(({ users }) => users.active.eq(placeholder("b") as never))
      .where(({ users }) => users.active.eq(placeholder("c") as never))
      .where(({ users }) => users.active.eq(placeholder("d") as never))
      .where(({ users }) => users.active.eq(placeholder("e") as never))
      .toCompiled<Record<string, boolean>>()
    expect(query({ a: true, b: false, c: true, d: false, e: true }).params).toEqual([1, 0, 1, 0, 1])
  })

  it("throws at the call, with the column, when the value does not fit", () => {
    const query = dbOf("pg")
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.born.eq(placeholder("day") as never))
      .toCompiled<{ day: string }>()
    expect(() => query({ day: "2024-13-40" })).toThrow(InvalidParameterError)
    expect(() => query({ day: "2024-13-40" })).toThrow('"users.born" takes a YYYY-MM-DD string')
    expect(query({ day: "2024-03-10" }).params).toEqual(["2024-03-10"])
  })

  it("leaves a column without a codec as it was", () => {
    const query = dbOf("sqlite")
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.name.eq(placeholder("name") as never))
      .toCompiled<{ name: string }>()
    expect(query({ name: "a" }).params).toEqual(["a"])
  })

  it("encodes an INSERT's placeholders too", () => {
    const query = dbOf("sqlite")
      .insertInto("users")
      .values({ name: "a", active: placeholder("active") as never })
      .toCompiled<{ active: boolean }>()
    expect(query({ active: true }).params).toEqual(["a", 1])
  })
})
