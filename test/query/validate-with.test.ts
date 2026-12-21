import * as v from "valibot"
import { describe, expect, expectTypeOf, it } from "vitest"
import { z } from "zod"

import { placeholder } from "../../src/builder/compiled.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver, Row } from "../../src/driver/types.ts"
import { InvalidArgumentError, ResultValidationError, SumakError } from "../../src/errors.ts"
import { dataMasking, softDelete } from "../../src/index.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { StandardSchemaV1 } from "../../src/schema/standard-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      age: integer(),
      born: timestamp(),
      deletedAt: timestamp(),
    },
  },
})

const ROWS: Row[] = [
  { id: 1, age: 20 },
  { id: 2, age: 30 },
  { id: 3, age: 40 },
]

function open(rows: Row[] = ROWS, plugins: Parameters<typeof sumak>[0]["plugins"] = []) {
  const seen: string[] = []
  const driver: Driver = mockDriver("pg", {
    connection: "single",
    query: async (sql) => {
      seen.push(sql)
      return rows.map((r) => ({ ...r }))
    },
    execute: async (sql) => {
      seen.push(sql)
      return { affected: 1 }
    },
    async *stream(sql) {
      seen.push(sql)
      for (const row of rows) yield { ...row }
    },
  })
  return { db: sumak({ dialect: pgDialect({ version: 17 }), schema, driver, plugins }), seen }
}

const Person = z.object({ id: z.number(), age: z.number().transform((n) => `${n}y`) })

async function failure(run: Promise<unknown>): Promise<ResultValidationError> {
  const error = await run.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(ResultValidationError)
  return error as ResultValidationError
}

describe("validateWith()", () => {
  it("returns the schema's value from many, one, first and stream", async () => {
    const { db } = open([ROWS[0]!])
    const q = db.selectFrom("users").select("id", "age").validateWith(Person)
    expectTypeOf(await q.many()).toEqualTypeOf<{ id: number; age: string }[]>()
    expect(await q.many()).toEqual([{ id: 1, age: "20y" }])
    expect(await q.one()).toEqual({ id: 1, age: "20y" })
    expect(await q.first()).toEqual({ id: 1, age: "20y" })
    const out: { id: number; age: string }[] = []
    for await (const row of q.stream()) out.push(row)
    expect(out).toEqual([{ id: 1, age: "20y" }])
  })

  it("first() is null when there is no row", async () => {
    const { db } = open([])
    expect(await db.selectFrom("users").select("id").validateWith(Person).first()).toBeNull()
    expect(
      await db
        .update("users")
        .set({ age: 1 })
        .allRows()
        .returning("id")
        .validateWith(Person)
        .first(),
    ).toBeNull()
  })

  it("takes a valibot schema", async () => {
    const { db } = open()
    const rows = await db
      .selectFrom("users")
      .select("id", "age")
      .validateWith(v.object({ id: v.number(), age: v.pipe(v.number(), v.transform(String)) }))
      .many()
    expectTypeOf(rows).toEqualTypeOf<{ id: number; age: string }[]>()
    expect(rows[2]).toEqual({ id: 3, age: "40" })
  })

  it("leaves toSQL() and exec() alone", async () => {
    const { db, seen } = open()
    const plain = db.update("users").set({ age: 1 }).allRows().returning("id")
    const checked = plain.validateWith(z.never())
    expect(checked.toSQL()).toEqual(plain.toSQL())
    expect(await checked.exec()).toEqual({ affected: 1 })
    expect(seen).toHaveLength(1)
  })

  it("reports the row's position and the issues, and holds no row", async () => {
    const { db } = open([ROWS[0]!, ROWS[1]!, { id: 3, age: "s3cret" }])
    for (const strict of [
      z.object({ id: z.number(), age: z.number() }),
      v.object({ id: v.number(), age: v.pipe(v.unknown(), v.number("not a number")) }),
    ]) {
      const error = await failure(
        db
          .selectFrom("users")
          .select("id", "age")
          .validateWith(strict as StandardSchemaV1)
          .many(),
      )
      expect(error).toBeInstanceOf(SumakError)
      expect(error.code).toBe("SUMAK_RESULT_INVALID")
      expect(error.rowIndex).toBe(2)
      expect(error.issues).toHaveLength(1)
      expect(Object.keys(error.issues[0]!).sort()).toEqual(["message", "path"])
      expect(error.issues[0]!.path).toEqual(["age"])
      expect(error.message).toBe("row 2 does not match the schema of .validateWith(): age")
      expect(JSON.stringify(error)).not.toContain("s3cret")
    }
  })

  it("a stream yields the rows before the one that fails", async () => {
    const { db } = open([ROWS[0]!, ROWS[1]!, { id: 3, age: null }])
    const out: unknown[] = []
    const error = await failure(
      (async () => {
        const q = db.selectFrom("users").select("id", "age").validateWith(Person)
        for await (const row of q.stream()) out.push(row)
      })(),
    )
    expect(out).toEqual([
      { id: 1, age: "20y" },
      { id: 2, age: "30y" },
    ])
    expect(error.rowIndex).toBe(2)
  })

  it("awaits an async schema one row at a time", async () => {
    const { db } = open()
    let running = 0
    let most = 0
    const slow: StandardSchemaV1<unknown, { id: number }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: async (value) => {
          most = Math.max(most, ++running)
          await new Promise((r) => setTimeout(r, 1))
          running--
          return { value: { id: (value as { id: number }).id * 10 } }
        },
      },
    }
    const rows = await db.selectFrom("users").select("id").validateWith(slow).many()
    expect(rows).toEqual([{ id: 10 }, { id: 20 }, { id: 30 }])
    expect(most).toBe(1)
  })

  it("sees decoded values and what result plugins made of them", async () => {
    const { db } = open(
      [{ id: 1, name: "Ada", born: "2024-01-02 03:04:05" }],
      [dataMasking({ rules: [{ column: "name", mask: () => "***" }] })],
    )
    const row = await db
      .selectFrom("users")
      .select("name", "born")
      .validateWith(z.object({ name: z.literal("***"), born: z.date() }))
      .one()
    expect(row.name).toBe("***")
    expect(row.born).toBeInstanceOf(Date)
  })

  it("counts positions as the caller sees them on a before page", async () => {
    const { db } = open([
      { id: 3, age: 40 },
      { id: 2, age: 30 },
      { id: 1, age: null },
    ])
    const q = db
      .selectFrom("users")
      .select("id", "age")
      .cursor(({ users }) => users.id, { before: 4, limit: 3 })
      .validateWith(Person)
    expect((await failure(q.many())).rowIndex).toBe(0)
    expect((await failure(q.first())).rowIndex).toBe(0)
    expect(
      (
        await failure(
          (async () => {
            for await (const _ of q.stream());
          })(),
        )
      ).rowIndex,
    ).toBe(0)
  })

  it("runs on every write that returns rows", async () => {
    const { db } = open([ROWS[0]!], [softDelete({ tables: ["users"], column: "deletedAt" })])
    const queries = [
      db.insertInto("users").values({ name: "a" }).returning("id", "age").validateWith(Person),
      db.update("users").set({ age: 1 }).allRows().returning("id", "age").validateWith(Person),
      db.deleteFrom("users").allRows().returning("id", "age").validateWith(Person),
      db
        .mergeInto("users")
        .using("users", "u2", (t) => t.u2.id.eq(t.users.id))
        .whenMatched()
        .delete()
        .returning(({ users }) => ({ id: users.id, age: users.age }))
        .validateWith(Person),
      db.softDelete("users").allRows().returning("id", "age").validateWith(Person),
      db.raw`SELECT 1`.validateWith(Person),
      db.raw`SELECT 1`.validateWith(Person).label("people"),
    ]
    for (const q of queries) {
      expect(await q.many()).toEqual([{ id: 1, age: "20y" }])
      expect(await q.one()).toEqual({ id: 1, age: "20y" })
      expect(await q.first()).toEqual({ id: 1, age: "20y" })
      const streamed: unknown[] = []
      for await (const row of q.stream()) streamed.push(row)
      expect(streamed).toEqual([{ id: 1, age: "20y" }])
    }
    expectTypeOf(await queries[0]!.one()).toEqualTypeOf<{ id: number; age: string }>()
  })

  it("db.batch() resolves to what the schemas made of the rows", async () => {
    const { db, seen } = open([ROWS[1]!, ROWS[0]!])
    const people = db.selectFrom("users").select("id", "age")
    const results = await db.batch([
      people.validateWith(Person),
      db.update("users").set({ age: 1 }).allRows().returning("id", "age").validateWith(Person),
      people.cursor(({ users }) => users.id, { before: 4, limit: 3 }).validateWith(Person),
    ])
    const [one, two] = [
      { id: 1, age: "20y" },
      { id: 2, age: "30y" },
    ]
    expect(results).toEqual([
      [two, one],
      [two, one],
      [one, two],
    ])
    expectTypeOf(results[0]).toEqualTypeOf<{ id: number; age: string }[]>()
    expect(seen.at(-1)).toBe("COMMIT")
  })

  it("a row that is refused rolls db.batch() back", async () => {
    const { db, seen } = open([{ id: 1, age: null }])
    const people = db.selectFrom("users").select("id", "age").validateWith(Person)
    expect((await failure(db.batch([people]))).rowIndex).toBe(0)
    expect(seen.at(-1)).toBe("ROLLBACK")
  })

  it("a write without returning() is a type error", () => {
    const { db } = open()
    const write = db.update("users").set({ age: 1 }).allRows()
    // @ts-expect-error needs returning()
    write.validateWith(Person)
  })

  it("a compiled query validates, also when another instance runs it", async () => {
    const { db } = open([ROWS[0]!])
    const byId = db
      .selectFrom("users")
      .select("id", "age")
      .where(({ users }) => users.id.eq(placeholder("id")))
      .validateWith(Person)
      .toCompiled<{ id: number }>()
    for (const q of [byId, open([ROWS[0]!]).db.prepared(byId)]) {
      expect(await q.many({ id: 1 })).toEqual([{ id: 1, age: "20y" }])
      expect(await q.one({ id: 1 })).toEqual({ id: 1, age: "20y" })
      expect(await q.first({ id: 1 })).toEqual({ id: 1, age: "20y" })
    }
  })

  it("the last schema wins", async () => {
    const { db } = open([ROWS[0]!])
    const q = db.selectFrom("users").select("id").validateWith(z.never()).validateWith(Person)
    expect(await q.one()).toEqual({ id: 1, age: "20y" })
  })

  it("refuses what is not a Standard Schema", () => {
    const { db } = open()
    for (const bad of [undefined, null, {}, { "~standard": {} }, () => true]) {
      expect(() =>
        db
          .selectFrom("users")
          .select("id")
          .validateWith(bad as never),
      ).toThrow(InvalidArgumentError)
      expect(() => db.raw`SELECT 1`.validateWith(bad as never)).toThrow(InvalidArgumentError)
    }
  })
})
