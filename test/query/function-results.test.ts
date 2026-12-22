import { describe, expect, it } from "vitest"

import type { ExpressionNode } from "../../src/ast/nodes.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { applyResultPlan, buildResultPlan } from "../../src/driver/result-plan.ts"
import { ResultDecodeError } from "../../src/errors.ts"
import { exists, val } from "../../src/query/expression.ts"
import type { Expression } from "../../src/query/expression.ts"
import { functionResult } from "../../src/query/function-results.ts"
import type { FunctionResult } from "../../src/query/function-results.ts"
import * as f from "../../src/query/functions.ts"
import {
  bigint,
  boolean,
  integer,
  jsonb,
  numeric,
  serial,
  text,
  timestamp,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"
import { CALLS, compiles } from "./functions-calls.ts"
import { roots, tables } from "./functions-fixture.ts"

const DIALECTS = ["pg", "mysql", "sqlite", "mssql"] as const
type Dialect = (typeof DIALECTS)[number]

/** The nodes a function builds that are not a call. */
const OTHER_NODES: Readonly<Partial<Record<ExpressionNode["type"], FunctionResult>>> = {
  array_expr: "array",
  binary_op: "boolean",
  date_interval: "timestamp",
  full_text_search: "boolean",
  grouping: "driver",
}

const names = Object.keys(CALLS) as (keyof typeof CALLS)[]

function nodeOf(name: keyof typeof CALLS, dialect: Dialect): ExpressionNode {
  let node: ExpressionNode | undefined
  roots[dialect].selectFrom("events").select(({ events }) => {
    node = CALLS[name](events, dialect).node
    return { x: val(1) }
  })
  return node!
}

function resultOf(name: keyof typeof CALLS): FunctionResult | undefined {
  const node = nodeOf(name, "pg")
  const call = node.type === "window_function" ? node.fn : node
  return call.type === "function_call" ? functionResult(call) : OTHER_NODES[call.type]
}

const { normalized } = defineSchema({ tables })

function decoded(name: keyof typeof CALLS, dialect: Dialect, value: unknown): unknown {
  const query = roots[dialect]
    .selectFrom("events")
    .select(({ events }) => ({ x: CALLS[name](events, dialect) }))
  const plan = buildResultPlan(query.build(), normalized, dialect)
  return applyResultPlan(plan, [{ x: value }])[0]!.x
}

describe("every function says what it returns", () => {
  it.each(names)("%s", (name) => {
    expect(resultOf(name)).toBeDefined()
  })

  it("a function sumak does not have says nothing", () => {
    expect(functionResult({ name: "SOUNDEX" })).toBeUndefined()
  })
})

const having = (...results: FunctionResult[]) =>
  names
    .filter((name) => results.includes(resultOf(name)!))
    .flatMap((name) => DIALECTS.map((dialect) => [name, dialect] as const))
    .filter(([name, dialect]) => compiles(name, dialect))

describe("a client that returns text, or 0 and 1", () => {
  it.each(having("count", "number", "rounded", "sum", "average"))(
    "%s on %s is a number",
    (name, dialect) => {
      expect(decoded(name, dialect, "12")).toBe(12)
      expect(decoded(name, dialect, 12)).toBe(12)
      expect(decoded(name, dialect, null)).toBe(null)
    },
  )

  it.each(having("boolean"))("%s on %s is a boolean", (name, dialect) => {
    expect(decoded(name, dialect, true)).toBe(true)
    if (dialect === "pg") return
    expect([decoded(name, dialect, 1), decoded(name, dialect, 0)]).toEqual([true, false])
  })

  it.each(having("timestamp"))("%s on %s is a Date", (name, dialect) => {
    expect(decoded(name, dialect, "2024-05-06 07:08:09")).toEqual(
      new Date("2024-05-06T07:08:09.000Z"),
    )
  })

  it.each(having("json"))("%s on %s is parsed", (name, dialect) => {
    const parsed = dialect === "pg" || dialect === "mysql"
    expect(decoded(name, dialect, parsed ? { a: 1 } : '{"a":1}')).toEqual({ a: 1 })
  })
})

const schema = defineSchema({
  tables: {
    v: {
      id: serial().primaryKey(),
      n: integer().notNull(),
      name: text().notNull(),
      big: bigint().notNull(),
      amount: numeric(10, 2).notNull(),
      rate: numeric(10, 4).notNull(),
      at: timestamp().notNull(),
      flag: boolean().notNull(),
      doc: jsonb<{ a: number }>().notNull(),
    },
  },
})

const dialects = {
  pg: pgDialect({ version: 17 as number }),
  mysql: mysqlDialect(),
  sqlite: sqliteDialect(),
  mssql: mssqlDialect({ version: 2022 }),
}

async function read(
  dialect: keyof typeof dialects,
  value: unknown,
  build: (v: any) => Expression<any>,
): Promise<unknown> {
  const driver = mockDriver(dialect, {
    query: async () => [{ x: value }],
    execute: async () => ({ affected: 0 }),
  })
  const row = await sumak({ dialect: dialects[dialect], driver, schema })
    .selectFrom("v")
    .select(({ v }) => ({ x: build(v) }))
    .one()
  return row.x
}

const over = { orderBy: [] }

describe("a function that returns a value of a column", () => {
  it.each([
    ["lag", (v: any) => f.lag(v.big).over(over)],
    ["lead", (v: any) => f.lead(v.big).over(over)],
    ["firstValue", (v: any) => f.firstValue(v.big).over(over)],
    ["lastValue", (v: any) => f.lastValue(v.big).over(over)],
    ["nthValue", (v: any) => f.nthValue(v.big, 2).over(over)],
    ["max over a window", (v: any) => f.max(v.big).over(over)],
    ["anyValue", (v: any) => f.anyValue(v.big)],
    ["greatest", (v: any) => f.greatest(v.n, v.big)],
    ["coalesce of a parameter first", (v: any) => f.coalesce(val(null), v.big)],
    ["lag of an integer with a bigint default", (v: any) => f.lag(v.n, 1, v.big).over(over)],
    ["a CASE branch", (v: any) => f.case_().when(v.flag.eq(true), v.big).else_(0).end()],
  ] as const)("%s keeps the codec of the column", async (_name, build) => {
    expect(await read("pg", "9007199254740993", build)).toBe(9007199254740993n)
  })

  it("arrays decode each element", async () => {
    const at = new Date("2024-05-06T07:08:09.000Z")
    expect(await read("pg", ["7", null], (v) => f.arrayAgg(v.big))).toEqual([7n, null])
    expect(await read("pg", ["2024-05-06 07:08:09"], (v) => f.arrayAgg(v.at))).toEqual([at])
    expect(await read("pg", ["7"], (v) => f.array([v.big]))).toEqual([7n])
    expect(await read("pg", ["1.50"], (v) => f.arrayAgg(v.amount))).toEqual(["1.50"])
    expect(await read("pg", "{a,NULL}", (v) => f.arrayAgg(v.name))).toEqual(["a", null])
  })

  it("values of two sorts stay as the client returns them", async () => {
    const mixed = (v: any) => f.case_().when(v.flag.eq(true), v.doc).else_("none").end()
    expect(await read("sqlite", "none", mixed)).toBe("none")
    const named = (v: any) => f.case_().when(v.flag.eq(true), v.big).else_(v.name).end()
    expect(await read("sqlite", "none", named)).toBe("none")
  })
})

describe("a value that is one of several", () => {
  const either = (a: (v: any) => any, b: (v: any) => any) => (v: any) =>
    f.case_().when(v.flag.eq(true), a(v)).else_(b(v)).end()

  it.each([
    ["greatest() of a count and a fraction", (v: any) => f.greatest(f.count(), 1.5), "1.5", 1.5],
    [
      "a bigint column or a fraction",
      either(
        (v) => v.big,
        () => 1.5,
      ),
      "1.5",
      1.5,
    ],
    [
      "a bigint or a numeric column",
      either(
        (v) => v.big,
        (v) => v.amount,
      ),
      "10.50",
      "10.50",
    ],
    [
      "coalesce() of a count and an average",
      (v: any) => f.coalesce(f.count(v.n), f.avg(v.n)),
      "2.5",
      2.5,
    ],
  ] as const)("%s", async (_name, build, given, expected) => {
    expect(await read("pg", given, build)).toBe(expected)
  })

  it.each(["sqlite", "mssql"] as const)("keeps the digits of the larger scale on %s", async (d) => {
    expect(await read(d, 1.2345, (v) => f.greatest(v.amount, v.rate))).toBe("1.2345")
    expect(await read(d, 0.125, (v) => f.coalesce(v.amount, 0.125))).toBe("0.125")
    expect(await read(d, 1.5, (v) => f.coalesce(v.amount, 0))).toBe("1.50")
  })

  it("a condition next to a bit column is a boolean on SQL Server", async () => {
    const build = either(
      (v) => v.flag,
      (v) => v.n.isNull(),
    )
    expect(await read("mssql", 1, build)).toBe(true)
    expect(await read("mssql", false, build)).toBe(false)
  })
})

describe("JSON on MariaDB", () => {
  it("is parsed by the driver, which knows what the client has parsed already", () => {
    const query = sumak({ dialect: dialects.mysql, schema })
      .selectFrom("v")
      .select(({ v }) => ({ x: v.doc.at("a") }))
    const plan = buildResultPlan(query.build(), schema.normalized, "mysql", { mariadb: true })
    expect(plan.json).toEqual(["x"])
    expect(applyResultPlan(plan, [{ x: "live" }])).toEqual([{ x: "live" }])
  })
})

describe("operators and values", () => {
  it.each([
    ["eq", (v: any) => v.n.eq(1)],
    ["like", (v: any) => v.name.like("a%")],
    ["and", (v: any) => v.flag.and(v.n.gt(1))],
    ["not", (v: any) => v.flag.not()],
    ["in", (v: any) => v.n.in([1, 2])],
    ["between", (v: any) => v.n.between(1, 2)],
    ["isNull", (v: any) => v.n.isNull()],
    ["distinctFrom", (v: any) => v.n.distinctFrom(1)],
    ["exists", () => exists(sumak({ dialect: dialects.pg, schema }).selectFrom("v").select("id"))],
    ["a CASE of booleans", (v: any) => f.case_().when(v.n.gt(1), true).else_(false).end()],
    ["val(true)", () => val(true)],
  ] as const)("%s is a boolean where the client returns 1", async (_name, build) => {
    expect(await read("mysql", 1, build)).toBe(true)
    expect(await read("sqlite", 0, build)).toBe(false)
  })

  it.each([
    ["add", (v: any) => v.n.add(1)],
    ["sub", (v: any) => v.n.sub(1)],
    ["mul", (v: any) => v.n.mul(2)],
    ["div", (v: any) => v.n.div(2)],
    ["mod", (v: any) => v.n.mod(2)],
    ["neg", (v: any) => v.n.neg()],
  ] as const)("%s is a number where the client returns text", async (_name, build) => {
    expect(await read("pg", "1.50", build)).toBe(1.5)
  })

  it("a Date value is a Date where the client returns text", async () => {
    const at = new Date("2024-05-06T07:08:09.000Z")
    expect(await read("sqlite", at.toISOString(), () => val(at))).toEqual(at)
  })
})

describe("a computed number that a number cannot hold", () => {
  it("throws for a whole number beyond 2^53 in text", async () => {
    await expect(read("pg", "9007199254740993", (v) => f.abs(v.n))).rejects.toThrow(
      ResultDecodeError,
    )
    await expect(read("pg", "9007199254740993", () => f.rowNumber().over(over))).rejects.toThrow(
      ResultDecodeError,
    )
  })

  it("does not throw for a number that is rounded by nature", async () => {
    expect(await read("pg", "1000000000000000000.0000", (v) => f.variancePop(v.n))).toBe(1e18)
    expect(await read("pg", "1000000000000000000.0000", (v) => f.power(v.n, 2))).toBe(1e18)
  })

  it("keeps a number the client returned, also a large one or infinity", async () => {
    expect(await read("pg", 1e300, (v) => f.exp(v.n))).toBe(1e300)
    expect(await read("pg", Infinity, (v) => f.power(v.n, 2))).toBe(Infinity)
    expect(await read("pg", "NaN", (v) => f.abs(v.n))).toBeNaN()
  })
})

describe("a call by name", () => {
  it("stays as the client returns it, except the names that were decoded before", async () => {
    expect(await read("pg", "1.5", (v) => f.sqlFn<string>("round", v.amount))).toBe("1.5")
    expect(
      await read("sqlite", 1, (v) => f.unsafeSqlFn<number>("json_exists", v.doc, val("$.a"))),
    ).toBe(1)
    expect(await read("pg", "3", () => f.sqlFn<number>("count"))).toBe(3)
  })
})
