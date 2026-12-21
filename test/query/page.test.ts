import Database from "better-sqlite3"
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from "vitest"
import { z } from "zod"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Driver, Row } from "../../src/driver/types.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import {
  ConflictingClausesError,
  InvalidArgumentError,
  InvalidCursorError,
  InvalidQueryError,
  ResultValidationError,
} from "../../src/errors.ts"
import { dataMasking, multiTenant, queryLimit, softDelete, sql } from "../../src/index.ts"
import type { CursorPage } from "../../src/index.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import {
  bigint,
  boolean,
  bytea,
  doublePrecision,
  integer,
  json,
  numeric,
  serial,
  text,
  timestamp,
  timestamptz,
  uuid,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { count, upper } from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    items: {
      id: serial().primaryKey(),
      userName: text().notNull(),
      teamId: integer().notNull(),
      price: numeric(20, 4).notNull(),
      madeAt: timestamp().notNull(),
      seenAt: timestamptz().notNull(),
      big: bigint().notNull(),
      hot: boolean().notNull(),
      ratio: doublePrecision().notNull(),
      state: text().oneOf(["new", "old"]).notNull(),
      note: text(),
      data: json().notNull(),
      bytes: bytea().notNull(),
      code: uuid().notNull().unique(),
      deletedAt: timestamp(),
    },
    parts: { itemId: integer().notNull(), n: integer().notNull(), label: text() },
    pairs: defineTable(
      "pairs",
      { a: integer().notNull(), b: integer().notNull(), c: integer().notNull() },
      { constraints: { uniques: [["a", "b"]] } },
    ),
  },
})

type AnyDialect = Parameters<typeof sumak>[0]["dialect"]
type Statement = [sql: string, params: readonly unknown[]]

function recording(dialect: AnyDialect, rows: Row[] = []) {
  const seen: Statement[] = []
  const driver: Driver = mockDriver(dialect.name, {
    connection: "single",
    query: async (sql, params) => {
      seen.push([sql, params])
      return rows.map((r) => ({ ...r }))
    },
    execute: async () => ({ affected: 0 }),
  })
  return { db: sumak({ dialect, schema, driver }), seen }
}

describe("page() statements", () => {
  const run = async (dialect: AnyDialect) => {
    const last = {
      userName: "x",
      sumak_c0: "2024-01-02 03:04:05.123456",
      sumak_c1: "12.5000",
      sumak_c2: "9007199254740993",
      sumak_c3: 7,
    }
    const { db, seen } = recording(dialect, [last])
    const q = db
      .selectFrom("items")
      .select("userName")
      .where(({ items }) => items.teamId.eq(3))
      .cursor(({ items }) => [items.madeAt.desc(), items.price, items.big, items.id], { limit: 2 })
    const first = await q.page()
    expect(first.rows).toEqual([{ userName: "x" }])
    await q.page({ before: first.startCursor })
    return seen
  }

  it("on PostgreSQL reads exact keys as text and binds them as text", async () => {
    const [first, second] = await run(pgDialect())
    expect(first).toEqual([
      'SELECT "user_name" AS "userName", CAST("made_at" AS text) AS "sumak_c0", CAST("price" AS text) AS "sumak_c1", CAST("big" AS text) AS "sumak_c2", "id" AS "sumak_c3" FROM "items" WHERE ("team_id" = $1) ORDER BY "made_at" DESC, "price" ASC, "big" ASC, "id" ASC LIMIT $2',
      [3, 3],
    ])
    expect(second![0]).toContain(
      'WHERE (("team_id" = $1) AND (((("made_at" > $2) OR (("made_at" = $3) AND ("price" < $4)))',
    )
    expect(second![0]).toContain(
      'ORDER BY "made_at" ASC, "price" DESC, "big" DESC, "id" DESC LIMIT $12',
    )
    const at = "2024-01-02 03:04:05.123456"
    expect(second![1]).toEqual([
      3,
      at,
      at,
      "12.5000",
      at,
      "12.5000",
      "9007199254740993",
      at,
      "12.5000",
      "9007199254740993",
      7,
      3,
    ])
  })

  it("on SQLite compares the stored value", async () => {
    const [first, second] = await run(sqliteDialect())
    expect(first![0]).toBe(
      'SELECT "user_name" AS "userName", "made_at" AS "sumak_c0", "price" AS "sumak_c1", CAST("big" AS text) AS "sumak_c2", "id" AS "sumak_c3" FROM "items" WHERE ("team_id" = ?) ORDER BY "made_at" DESC, "price" ASC, "big" ASC, "id" ASC LIMIT ?',
    )
    expect(second![0]).toContain('("made_at" > ?)')
  })

  it("on MySQL casts the text back to the exact type", async () => {
    const [first, second] = await run(mysqlDialect())
    expect(first![0]).toBe(
      "SELECT `user_name` AS `userName`, CAST(`made_at` AS CHAR) AS `sumak_c0`, CAST(`price` AS CHAR) AS `sumak_c1`, CAST(`big` AS CHAR) AS `sumak_c2`, `id` AS `sumak_c3` FROM `items` WHERE (`team_id` = ?) ORDER BY `made_at` DESC, `price` ASC, `big` ASC, `id` ASC LIMIT ?",
    )
    expect(second![0]).toContain("(`made_at` > CAST(? AS DATETIME(6)))")
    expect(second![0]).toContain("(`price` < CAST(? AS DECIMAL(20,4)))")
  })

  it("on SQL Server converts with style 126 and casts to the column type", async () => {
    const [first, second] = await run(mssqlDialect())
    expect(first![0]).toBe(
      "SELECT TOP (@p0) [user_name] AS [userName], CONVERT(nvarchar(50), [made_at], 126) AS [sumak_c0], CONVERT(nvarchar(50), [price], 126) AS [sumak_c1], CAST([big] AS nvarchar(max)) AS [sumak_c2], [id] AS [sumak_c3] FROM [items] WHERE ([team_id] = @p1) ORDER BY [made_at] DESC, [price] ASC, [big] ASC, [id] ASC",
    )
    expect(first![1]).toEqual([3, 3])
    expect(second![0]).toContain("([made_at] > CAST(@p2 AS datetime2))")
    expect(second![0]).toContain("([price] < CAST(@p4 AS numeric(20,4)))")
  })

  it("selects every column when the query names none", async () => {
    const { db, seen } = recording(pgDialect())
    await db
      .selectFrom("items")
      .cursor(({ items }) => items.id, { limit: 1 })
      .page()
    expect(seen[0]![0]).toMatch(
      /^SELECT .*"user_name" AS "userName".*"id" AS "sumak_c0" FROM "items"/,
    )
  })
})

let raw: Database.Database

beforeEach(() => {
  raw = new Database(":memory:")
})

afterEach(() => {
  raw.close()
})

const item = (i: number) => ({
  userName: `user${i % 2}`,
  teamId: i % 2,
  price: `${i % 3}.5000`,
  madeAt: new Date(Date.UTC(2024, 0, 1, 0, 0, 0, i % 3)),
  seenAt: new Date(Date.UTC(2024, 0, 1, 0, 0, 0, i % 2)),
  big: 9007199254740992n + BigInt(i % 3),
  hot: i % 2 === 0,
  ratio: (i % 3) / 3,
  state: (i % 2 === 0 ? "new" : "old") as "new" | "old",
  data: {},
  bytes: new Uint8Array([1]),
  code: `00000000-0000-4000-8000-00000000000${i}`,
  deletedAt: i === 4 ? new Date(0) : null,
})

async function open(plugins: Parameters<typeof sumak>[0]["plugins"] = []) {
  const config = {
    dialect: sqliteDialect(),
    schema,
    driver: betterSqlite3Driver(raw as unknown as BetterSqlite3Database),
  }
  const db = sumak(config)
  await applyMigration(db, {}, schema)
  await db.insertInto("items").values([1, 2, 3, 4, 5, 6, 7].map(item)).exec()
  return sumak({ ...config, plugins })
}

type Paged = { page(options?: object): Promise<CursorPage<{ id: number }>> }

async function walk(q: Paged, secret?: string): Promise<number[]> {
  const ids: number[] = []
  const back: number[] = []
  let page = await q.page({ secret })
  for (;;) {
    ids.push(...page.rows.map((r) => r.id))
    if (!page.hasNext) break
    page = await q.page({ after: page.endCursor, secret })
  }
  for (;;) {
    back.unshift(...page.rows.map((r) => r.id))
    if (!page.hasPrev) break
    page = await q.page({ before: page.startCursor, secret })
  }
  expect(back).toEqual(ids)
  return ids
}

describe("page() on SQLite", () => {
  it("walks 7 rows by 3, forwards and back", async () => {
    const db = await open()
    const q = db
      .selectFrom("items")
      .select("id")
      .cursor(({ items }) => items.id, { limit: 3 })
    const ids = (p: CursorPage<{ id: number }>) => [p.rows.map((r) => r.id), p.hasPrev, p.hasNext]
    const a = await q.page()
    expectTypeOf(a).toEqualTypeOf<CursorPage<{ id: number }>>()
    expect(ids(a)).toEqual([[1, 2, 3], false, true])
    const b = await q.page({ after: a.endCursor })
    expect(ids(b)).toEqual([[4, 5, 6], true, true])
    const c = await q.page({ after: b.endCursor })
    expect(ids(c)).toEqual([[7], true, false])
    const back = await q.page({ before: c.startCursor })
    expect(ids(back)).toEqual([[4, 5, 6], true, true])
    expect(back).toEqual({ ...b })
    expect(ids(await q.page({ before: back.startCursor }))).toEqual([[1, 2, 3], false, true])
  })

  it("an empty page has no cursors, and null is no position", async () => {
    const db = await open()
    const q = db
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.id.gt(99))
      .cursor(({ items }) => items.id, { limit: 3 })
    expect(await q.page({ after: null, before: null })).toEqual({
      rows: [],
      hasNext: false,
      hasPrev: false,
      startCursor: null,
      endCursor: null,
    })
  })

  it("returns every row once for every type of key, signed or not", async () => {
    const db = await open()
    const columns = [
      "userName",
      "teamId",
      "price",
      "madeAt",
      "seenAt",
      "big",
      "hot",
      "ratio",
      "state",
      "code",
    ] as const
    for (const column of columns) {
      for (const direction of ["asc", "desc"] as const) {
        const base = db.selectFrom("items").select("id")
        const all = await base.orderBy(({ items }) => [items[column][direction](), items.id]).many()
        const q = base.cursor(({ items }) => [items[column][direction](), items.id], { limit: 2 })
        expect(await walk(q), `${column} ${direction}`).toEqual(all.map((r) => r.id))
        expect(await walk(q, "s"), `${column} ${direction}`).toEqual(all.map((r) => r.id))
      }
    }
  })

  it("a unique column alone is enough, and so are all columns of a unique constraint", async () => {
    const db = await open()
    expect(
      await walk(
        db
          .selectFrom("items")
          .select("id")
          .cursor(({ items }) => items.code, { limit: 2 }),
      ),
    ).toEqual([1, 2, 3, 4, 5, 6, 7])
    const pairs = db.selectFrom("pairs").select("c")
    await pairs.cursor(({ pairs }) => [pairs.b, pairs.a], { limit: 2 }).page()
    await expect(pairs.cursor(({ pairs }) => pairs.a, { limit: 2 }).page()).rejects.toThrow(
      'must include the primary key or a unique constraint of "pairs"',
    )
  })

  it("keeps the row filters, and the hidden keys away from plugins and validateWith", async () => {
    const db = await open([
      multiTenant({ tables: ["items"], column: "teamId", tenantId: 0 }),
      softDelete({ tables: ["items"], column: "deletedAt" }),
      queryLimit({ maxRows: 1 }),
      dataMasking({ rules: [{ column: "userName", mask: () => "***" }] }),
    ])
    const q = db
      .selectFrom("items", "i")
      .select("id", "userName")
      .cursor(({ i }) => [i.teamId, i.id], { limit: 2 })
      .validateWith(z.strictObject({ id: z.number(), userName: z.literal("***") }))
    const page = await q.page()
    expect(page.rows).toEqual([
      { id: 2, userName: "***" },
      { id: 6, userName: "***" },
    ])
    expect(page.hasNext).toBe(false)
  })

  it("a refused row of a before page has its position on the page", async () => {
    const db = await open()
    const base = db
      .selectFrom("items")
      .select("id")
      .cursor(({ items }) => items.id, { limit: 3 })
    const { endCursor } = await base.page({ after: (await base.page()).endCursor })
    const error = await base
      .validateWith(z.object({ id: z.number().max(4) }))
      .page({ before: endCursor })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ResultValidationError)
    expect((error as ResultValidationError).rowIndex).toBe(2)
  })

  it("pages a query with a join", async () => {
    const db = await open()
    const q = db
      .selectFrom("items")
      .leftJoin("parts", ({ items, parts }) => parts.itemId.eq(items.id))
      .select(({ items, parts }) => ({ id: items.id, label: parts.label }))
      .cursor(({ items }) => items.id, { limit: 4 })
    expect(await walk(q)).toEqual([1, 2, 3, 4, 5, 6, 7])
  })
})

describe("page() refuses", () => {
  const cursorFor = async () => {
    const { db, seen } = recording(pgDialect(), [{ id: 1, sumak_c0: 1 }])
    const q = db
      .selectFrom("items")
      .select("id")
      .cursor(({ items }) => items.id, { limit: 3 })
    const plain = (await q.page()).endCursor!
    const signed = (await q.page({ secret: "s" })).endCursor!
    seen.length = 0
    return { db, seen, q, plain, signed }
  }
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")

  it("writes a cursor as base64url JSON, and a signature after a dot", async () => {
    const { plain, signed } = await cursorFor()
    expect(plain).toBe(encode({ v: 1, k: ["id:asc"], c: [1] }))
    const [payload, signature] = signed.split(".")
    expect(payload).toBe(plain)
    expect(signature).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it("a cursor that was changed or is of another query, before any statement", async () => {
    const { db, seen, q, plain, signed } = await cursorFor()
    const bad: [string, object][] = [
      ["empty", { after: "" }],
      ["not a string", { after: 5 }],
      ["not base64url", { after: "a+b=" }],
      ["not JSON", { after: "AAAA" }],
      ["a changed byte", { after: `A${plain.slice(1)}` }],
      ["null", { after: encode(null) }],
      ["another version", { after: encode({ v: 2, k: ["id:asc"], c: [1] }) }],
      ["another direction", { after: encode({ v: 1, k: ["id:desc"], c: [1] }) }],
      ["too many values", { after: encode({ v: 1, k: ["id:asc"], c: [1, 2] }) }],
      ["a value of another type", { after: encode({ v: 1, k: ["id:asc"], c: ["1"] }) }],
      ["an object as a value", { after: encode({ v: 1, k: ["id:asc"], c: [{ a: 1 }] }) }],
      ["no signature with a secret", { after: plain, secret: "s" }],
      ["a signature without a secret", { after: signed }],
      ["another secret", { after: signed, secret: "t" }],
      ["a changed byte under a signature", { before: `f${signed.slice(1)}`, secret: "s" }],
      ["a changed signature", { before: `${signed.slice(0, -2)}AA`, secret: "s" }],
      ["two signatures", { before: `${signed}.x`, secret: "s" }],
    ]
    for (const [name, options] of bad) {
      const error = await q.page(options).catch((e: unknown) => e)
      expect(error, name).toBeInstanceOf(InvalidCursorError)
      expect((error as InvalidCursorError).code).toBe("SUMAK_CURSOR_INVALID")
    }
    const other = db
      .selectFrom("items")
      .select("id")
      .cursor(({ items }) => [items.teamId, items.id], { limit: 3 })
    await expect(other.page({ after: plain })).rejects.toThrow("another ordering")
    expect(seen).toEqual([])
    await q.page({ after: signed, secret: "s" })
    expect(seen).toHaveLength(1)
  })

  it("two positions, and an empty secret", async () => {
    const { q, plain, seen } = await cursorFor()
    await expect(q.page({ after: plain, before: plain })).rejects.toThrow(ConflictingClausesError)
    await expect(q.page({ secret: "" })).rejects.toThrow(InvalidArgumentError)
    expect(seen).toEqual([])
  })

  it("a query without cursor(), or one that changed what cursor() set", async () => {
    const { db } = await cursorFor()
    const base = db.selectFrom("items").select("id")
    const by = base.cursor(({ items }) => items.id, { limit: 3 })
    await expect(base.page()).rejects.toThrow(InvalidQueryError)
    const conflicts = [
      base.cursor(({ items }) => items.id, { limit: 3, after: 1 }),
      by.orderBy("teamId"),
      by.clearOrderBy(),
      by.limit(3),
      by.offset(1),
      by.distinct(),
      by.groupBy("id"),
      by.union(base),
      db
        .selectFrom("items")
        .select({ n: count() })
        .cursor(({ items }) => items.id, { limit: 3 }),
    ]
    for (const q of conflicts) await expect(q.page()).rejects.toThrow(ConflictingClausesError)
    await expect(base.cursor(({ items }) => items.id, { limit: 0 }).page()).rejects.toThrow(
      InvalidArgumentError,
    )
  })

  it("an output with the database name of a key, which ORDER BY would read", async () => {
    const taken = (dialect: AnyDialect, name: string) =>
      recording(dialect)
        .db.selectFrom("items")
        .select(({ items }) => ({ [name]: items.note }))
        .cursor(({ items }) => [items.userName, items.id], { limit: 1 })
        .page()
    for (const dialect of [pgDialect(), mysqlDialect(), sqliteDialect(), mssqlDialect()]) {
      await expect(taken(dialect, "user_name")).rejects.toThrow('names another value "user_name"')
      expect((await taken(dialect, "userName")).rows).toEqual([])
    }
    for (const dialect of [mysqlDialect(), sqliteDialect(), mssqlDialect()]) {
      await expect(taken(dialect, "ID")).rejects.toThrow('names another value "id"')
    }
    expect((await taken(pgDialect(), "ID")).rows).toEqual([])
  })

  it("a key that dataMasking masks, before any statement", async () => {
    const { db: plain, seen } = recording(pgDialect(), [{ id: 1, userName: "Ada", sumak_c0: 1 }])
    const db = plain.use(dataMasking({ rules: [{ column: "userName", mask: () => "***" }] }))
    const items = db.selectFrom("items")
    const masked: Paged[] = [
      items.select("id", "userName").cursor((t) => [t.items.userName, t.items.id], { limit: 1 }),
      items.select("id").cursor((t) => [t.items.id, t.items.userName], { limit: 1 }),
      items
        .select((t) => ({ id: t.items.id, who: t.items.userName }))
        .cursor((t) => [t.items.userName, t.items.id], { limit: 1 }),
      db
        .selectFrom("items", "i")
        .select("id")
        .cursor(({ i }) => [i.userName.desc(), i.id], { limit: 1 }),
      items
        .select("id")
        .cursor((t) => [t.items.userName, t.items.id], { limit: 1 })
        .validateWith(z.object({ id: z.number() })),
      items.selectAllExcept("userName").cursor((t) => [t.items.userName, t.items.id], { limit: 1 }),
      items.selectAll().cursor((t) => [t.items.userName, t.items.id], { limit: 1 }),
    ]
    for (const q of masked) {
      const error = await q.page({ secret: "s" }).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(InvalidQueryError)
      expect((error as Error).message).toContain('"userName" is masked')
    }
    const renamed = items
      .select((t) => ({ id: t.items.id, userName: t.items.code }))
      .cursor((t) => t.items.code, { limit: 1 })
    await expect(renamed.page()).rejects.toThrow('"code" is masked')
    expect(seen).toEqual([])
    const page = await items
      .select("id", "userName")
      .cursor((t) => t.items.id, { limit: 1 })
      .page()
    expect(page.rows).toEqual([{ id: 1, userName: "***" }])
    expect(page.endCursor).not.toBeNull()
    expect(seen).toHaveLength(1)
  })

  it("an aggregate of the rows, but not one inside a subquery", async () => {
    const { db, seen } = recording(pgDialect())
    const totals = db.selectFrom("parts").select({ n: count() })
    await db
      .selectFrom("items")
      .select(({ items }) => ({ last: items.id.in(totals) }))
      .cursor(({ items }) => items.id, { limit: 1 })
      .page()
    expect(seen[0]![0]).toContain('"id" IN (SELECT COUNT(*) AS "n" FROM "parts")')
    const embedded = db
      .selectFrom("items")
      .select({ n: sql<number>`${count()} + 1` })
      .cursor(({ items }) => items.id, { limit: 1 })
    await expect(embedded.page()).rejects.toThrow(ConflictingClausesError)
    expect(seen).toHaveLength(1)
  })

  it("keys that cannot give every row once", async () => {
    const { db, seen } = await cursorFor()
    const items = db.selectFrom("items").select("id")
    const joined = items.innerJoin("parts", ({ items, parts }) => parts.itemId.eq(items.id))
    const derived = db.selectFrom(items.as("d")).select("id")
    const bad: [Paged, string][] = [
      [items.cursor(({ items }) => items.teamId, { limit: 1 }), "must include the primary key"],
      [items.cursor(({ items }) => [items.note, items.id], { limit: 1 }), '"note" can be NULL'],
      [items.cursor(({ items }) => [items.data, items.id], { limit: 1 }), '"data" (json)'],
      [items.cursor(({ items }) => [items.bytes, items.id], { limit: 1 }), '"bytes" (bytea)'],
      [
        items.cursor(({ items }) => [upper(items.userName), items.id], { limit: 1 }),
        'every key must be a column of "items"',
      ],
      [joined.cursor(({ parts }) => parts.n, { limit: 1 }), 'a column of "items"'],
      [
        db
          .selectFrom("items")
          .fullJoin("parts", ({ items, parts }) => parts.itemId.eq(items.id))
          .select(({ items }) => ({ id: items.id }))
          .cursor(({ items }) => items.id, { limit: 1 }) as unknown as Paged,
        "RIGHT or FULL join",
      ],
      [derived.cursor(({ d }) => d.id, { limit: 1 }), "must be a table of the schema"],
      [
        db
          .with("items", items)
          .selectFrom("items")
          .select("id")
          .cursor(({ items }) => items.id, { limit: 1 }),
        "must be a table of the schema",
      ],
      [
        db
          .selectFrom("items")
          .select(({ items }) => ({ id: items.teamId }))
          .cursor(({ items }) => items.id, { limit: 1 }),
        'names another value "id"',
      ],
    ]
    for (const [q, message] of bad) {
      const error = await q.page().catch((e: unknown) => e)
      expect(error, message).toBeInstanceOf(InvalidQueryError)
      expect((error as Error).message).toContain(message)
    }
    const mysql = recording(mysqlDialect()).db
    await expect(
      mysql
        .selectFrom("items")
        .select("id")
        .cursor(({ items }) => [items.state, items.id], { limit: 1 })
        .page(),
    ).rejects.toThrow("cannot be a key on mysql")
    expect(seen).toEqual([])
  })
})
