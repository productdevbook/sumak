import { expect, it } from "vitest"

import { generateDDL } from "../../src/ddl.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { Driver } from "../../src/driver/types.ts"
import { datetime2, money, nvarchar } from "../../src/mssql.ts"
import { decimal, mediumint, tinyint, year } from "../../src/mysql.ts"
import { column } from "../../src/query/expression.ts"
import { jsonArrayFrom, jsonObjectFrom } from "../../src/query/json-from.ts"
import {
  bigint,
  bigserial,
  boolean,
  bytea,
  char,
  customType,
  date,
  doublePrecision,
  integer,
  interval,
  json,
  jsonb,
  numeric,
  real,
  smallint,
  text,
  time,
  timestamp,
  timestamptz,
  uuid,
  varchar,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { inet, int4range } from "../../src/schema/pg-types.ts"
import { blob } from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"

const INSTANT = new Date("2024-05-06T07:08:09.123Z")
export const EXACT = "1234567890123456789012.345"

const common = {
  c_smallint: [smallint(), 7],
  c_integer: [integer(), -42],
  c_bigint: [bigint(), 9007199254740993n],
  c_bigint_number: [bigint({ mode: "number" }), 12345],
  c_text: [text(), 'h\u00e9llo "\u2713" \\ \n'],
  c_varchar: [varchar(50), "\u00fcn\u00ef"],
  c_char: [char(3), "abc"],
  c_boolean: [boolean(), true],
  c_no: [boolean(), false],
  c_timestamp: [timestamp(), INSTANT],
  c_timestamptz: [timestamptz(), INSTANT],
  c_date: [date(), "2024-05-06"],
  c_time: [time(), "07:08:09"],
  c_uuid: [uuid(), "123e4567-e89b-12d3-a456-426614174000"],
  c_json: [json(), { a: [1, "x", null], "k.d": { b: true } }],
  c_jsonb: [jsonb(), [1, { b: 2 }]],
  c_numeric: [numeric(10, 2), "12.30"],
  c_numeric_number: [numeric({ mode: "number" }), 2],
  c_real: [real(), 0.1],
  c_double: [doublePrecision(), 0.1 + 0.2],
  c_whole: [doublePrecision(), 3],
  c_bytea: [bytea(), new Uint8Array([0, 1, 254, 255])],
} as const

const upper = customType<{ data: string }>({
  dataType: "varchar(20)",
  codec: {
    name: "upper",
    encode: (value) => value.toLowerCase(),
    decode: (value) => String(value).toUpperCase(),
  },
})

const own: Record<string, Record<string, readonly [any, unknown]>> = {
  pg: {
    c_empty: [bytea(), new Uint8Array([])],
    c_interval: [interval(), "1 day 02:03:04"],
    c_inet: [inet(), "192.168.0.1"],
    c_range: [int4range(), "[1,5)"],
    c_ints: [integer().array(), [1, 2, 3]],
    c_grid: [
      integer().array(2),
      [
        [1, 2],
        [3, 4],
      ],
    ],
    c_bigints: [bigint().array(), [9007199254740993n, null, 1n]],
    c_numerics: [numeric().array(), ["1.5", null]],
    c_texts: [text().array(), ["a,b", 'q"', "NULL"]],
    c_dates: [date().array(), ["2024-05-06"]],
    c_stamps: [timestamp().array(), [INSTANT]],
    c_exact: [numeric(), EXACT],
  },
  mysql: {
    c_empty: [bytea(), new Uint8Array([])],
    c_tiny: [tinyint({ unsigned: true }), 255],
    c_medium: [mediumint(), -8388608],
    c_year: [year(), 2024],
    c_exact: [decimal(30, 3), EXACT],
    c_one_of: [text().oneOf(["a", "b"]), "a"],
  },
  mariadb: {
    c_empty: [bytea(), new Uint8Array([])],
    c_tiny: [tinyint({ unsigned: true }), 255],
    c_medium: [mediumint(), -8388608],
    c_year: [year(), 2024],
    c_exact: [decimal(30, 3), EXACT],
    c_one_of: [text().oneOf(["a", "b"]), "a"],
  },
  sqlite: { c_empty: [bytea(), new Uint8Array([])], c_blob: [blob(), new Uint8Array([7, 0, 9])] },
  mssql: {
    c_money: [money(), "12.3456"],
    c_nvarchar: [nvarchar("max"), "\u2713"],
    c_datetime2: [datetime2(3), INSTANT],
  },
}

const plainBytes = (value: unknown): unknown => {
  if (value instanceof Uint8Array) return Uint8Array.from(value)
  if (Array.isArray(value)) return value.map(plainBytes)
  if (value !== null && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plainBytes(v)]))
  }
  return value
}

const relationTables = {
  jr_users: {
    id: integer().primaryKey(),
    name: varchar(40).notNull(),
    managerId: integer(),
  },
  jr_posts: {
    id: integer().primaryKey(),
    userId: integer().notNull(),
    title: varchar(40).notNull(),
    views: bigint(),
  },
  jr_comments: {
    id: integer().primaryKey(),
    postId: integer().notNull(),
    body: varchar(40).notNull(),
  },
}

export const jsonRelationSchema = (engine: string) => {
  const columns = { ...common, ...own[engine], c_upper: [upper(), "MIXED"] as const }
  return defineSchema({
    tables: {
      ...relationTables,
      jr_types: {
        id: bigserial().primaryKey(),
        parentId: integer().notNull(),
        ...Object.fromEntries(Object.entries(columns).map(([key, [column]]) => [key, column])),
      },
    },
    relations: ({ one, many }) => ({
      jr_users: {
        posts: many("jr_posts", { from: "id", to: "userId" }),
        manager: one("jr_users", { from: "managerId", to: "id" }),
        reports: many("jr_users", { from: "id", to: "managerId" }),
      },
      jr_posts: { comments: many("jr_comments", { from: "id", to: "postId" }) },
    }),
  })
}

export interface JsonRelationTarget {
  dialect: Dialect
  driver: Driver
}

/** The nested-row cases every engine runs; `target` is read once the server is up. */
export function jsonRelationCases(engine: string, target: () => Promise<JsonRelationTarget>): void {
  const values = Object.fromEntries(
    Object.entries({ ...common, ...own[engine], c_upper: [upper(), "MIXED"] as const }).map(
      ([key, [, value]]) => [key, value],
    ),
  )

  const setup = async (): Promise<any> => {
    const schema = jsonRelationSchema(engine)
    const db = sumak({ ...(await target()), schema }) as any
    for (const table of Object.keys(schema.normalized)) {
      await db.driver().execute(`DROP TABLE IF EXISTS ${table}`, [])
    }
    for (const { sql, params } of generateDDL(db)) await db.driver().execute(sql, params)
    await db
      .insertInto("jr_users")
      .values([
        { id: 1, name: "ann", managerId: null },
        { id: 2, name: "bob", managerId: 1 },
        { id: 3, name: "cat", managerId: 1 },
      ])
      .exec()
    await db
      .insertInto("jr_posts")
      .values([
        { id: 10, userId: 1, title: "a", views: 9n },
        { id: 11, userId: 1, title: "b", views: 100n },
        { id: 12, userId: 1, title: "c", views: 9007199254740993n },
        { id: 13, userId: 2, title: "d", views: null },
      ])
      .exec()
    await db
      .insertInto("jr_comments")
      .values([
        { id: 20, postId: 10, body: "x" },
        { id: 21, postId: 10, body: "y" },
        { id: 22, postId: 13, body: "z" },
      ])
      .exec()
    return db
  }

  it("a nested value equals the flat value of every column type", async () => {
    const db = await setup()
    await db
      .insertInto("jr_types")
      .values({ parentId: 1, ...values })
      .exec()
    await db.insertInto("jr_types").values({ parentId: 1 }).exec()
    await db
      .driver()
      .execute("UPDATE jr_types SET c_timestamp = '2024-05-06 07:08:09.123456' WHERE id = 1", [])
    const flat = await db.selectFrom("jr_types").selectAll().orderBy("id").many()
    const rows = (order?: true) => {
      const q = db
        .selectFrom("jr_types")
        .selectAll()
        .where(({ jr_types }: any) => jr_types.parentId.eq(column("id", "jr_users")))
      return order ? q.orderBy("id") : q
    }
    const nested = await db
      .selectFrom("jr_users")
      .select({ many: jsonArrayFrom(rows(true)), first: jsonObjectFrom(rows(true)) })
      .where(({ jr_users }: any) => jr_users.id.eq(1))
      .one()
    expect(plainBytes(nested.many)).toEqual(plainBytes(flat))
    expect(plainBytes(nested.first)).toEqual(plainBytes(flat[0]))
    expect(nested.many[0].c_bigint).toBe(9007199254740993n)
    expect(nested.many[0].c_double).toBe(0.1 + 0.2)
    expect(nested.many[0].c_upper).toBe("MIXED")
    for (const [key, value] of Object.entries(nested.many[1])) {
      if (key !== "id" && key !== "parentId") expect([key, value]).toEqual([key, null])
    }
  })

  it("keeps the order and the limit of the nested query", async () => {
    const db = await setup()
    const posts = (direction: "ASC" | "DESC") =>
      jsonArrayFrom(
        db
          .selectFrom("jr_posts")
          .select("id", "views")
          .where(({ jr_posts }: any) => jr_posts.userId.eq(column("id", "jr_users")))
          .orderBy("views", direction)
          .limit(2),
      )
    const rows = await db
      .selectFrom("jr_users")
      .select("id")
      .select({ low: posts("ASC"), high: posts("DESC") })
      .orderBy("id")
      .many()
    expect(rows).toEqual([
      {
        id: 1,
        low: [
          { id: 10, views: 9n },
          { id: 11, views: 100n },
        ],
        high: [
          { id: 12, views: 9007199254740993n },
          { id: 11, views: 100n },
        ],
      },
      { id: 2, low: [{ id: 13, views: null }], high: [{ id: 13, views: null }] },
      { id: 3, low: [], high: [] },
    ])
  })

  it("nests two levels, with [] and null where nothing matches", async () => {
    const db = await setup()
    const comments = jsonArrayFrom(
      db
        .selectFrom("jr_comments")
        .select("id", "body")
        .where(({ jr_comments }: any) => jr_comments.postId.eq(column("id", "jr_posts")))
        .orderBy("id", "DESC"),
    )
    const author = jsonObjectFrom(
      db
        .selectFrom("jr_users")
        .select("name")
        .where(({ jr_users }: any) => jr_users.id.eq(column("userId", "jr_posts")))
        .where(({ jr_users }: any) => jr_users.name.neq("bob")),
    )
    const posts = await db
      .selectFrom("jr_posts")
      .select("id")
      .select({ author, comments })
      .where(({ jr_posts }: any) => jr_posts.id.in([10, 13]))
      .orderBy("id")
      .many()
    const ten = {
      id: 10,
      author: { name: "ann" },
      comments: [
        { id: 21, body: "y" },
        { id: 20, body: "x" },
      ],
    }
    expect(posts).toEqual([ten, { id: 13, author: null, comments: [{ id: 22, body: "z" }] }])
    const users = await db
      .selectFrom("jr_users")
      .select("id")
      .select({
        posts: jsonArrayFrom(
          db
            .selectFrom("jr_posts")
            .select("id")
            .select({ author, comments })
            .where(({ jr_posts }: any) => jr_posts.userId.eq(column("id", "jr_users")))
            .where(({ jr_posts }: any) => jr_posts.id.neq(11))
            .orderBy("id"),
        ),
      })
      .orderBy("id")
      .many()
    expect(users).toEqual([
      { id: 1, posts: [ten, { id: 12, author: { name: "ann" }, comments: [] }] },
      { id: 2, posts: [{ id: 13, author: null, comments: [{ id: 22, body: "z" }] }] },
      { id: 3, posts: [] },
    ])
  })

  it("loads related rows two levels deep in one statement", async () => {
    const db = await setup()
    const rows = await db
      .selectFrom("jr_users")
      .select("id")
      .with({
        posts: {
          select: ["id", "views"],
          where: ({ posts }: any) => posts.title.neq("b"),
          orderBy: ({ posts }: any) => posts.id.desc(),
          limit: 2,
          with: {
            comments: { select: ["id"], orderBy: ({ comments }: any) => comments.id.asc() },
          },
        },
      })
      .orderBy("id")
      .many()
    expect(rows).toEqual([
      {
        id: 1,
        posts: [
          { id: 12, views: 9007199254740993n, comments: [] },
          { id: 10, views: 9n, comments: [{ id: 20 }, { id: 21 }] },
        ],
      },
      { id: 2, posts: [{ id: 13, views: null, comments: [{ id: 22 }] }] },
      { id: 3, posts: [] },
    ])
  })

  it("loads a self relation with the right rows on every level", async () => {
    const db = await setup()
    const rows = await db
      .selectFrom("jr_users")
      .select("id")
      .with({
        manager: { select: ["name"] },
        reports: {
          select: ["id"],
          orderBy: ({ reports }: any) => reports.id.asc(),
          with: { manager: { select: ["id"] }, reports: { select: ["id"] } },
        },
      })
      .orderBy("id")
      .many()
    expect(rows).toEqual([
      {
        id: 1,
        manager: null,
        reports: [
          { id: 2, manager: { id: 1 }, reports: [] },
          { id: 3, manager: { id: 1 }, reports: [] },
        ],
      },
      { id: 2, manager: { name: "ann" }, reports: [] },
      { id: 3, manager: { name: "ann" }, reports: [] },
    ])
  })

  it("reads the nested rows of a derived table", async () => {
    const db = await setup()
    const inner = db
      .selectFrom("jr_users")
      .select("id")
      .select({
        posts: jsonArrayFrom(
          db
            .selectFrom("jr_posts")
            .select("views")
            .where(({ jr_posts }: any) => jr_posts.userId.eq(column("id", "jr_users"))),
        ),
      })
      .as("d")
    const rows = await db
      .selectFrom(inner)
      .select("posts")
      .where(({ d }: any) => d.id.eq(2))
      .many()
    expect(rows).toEqual([{ posts: [{ views: null }] }])
  })
}
