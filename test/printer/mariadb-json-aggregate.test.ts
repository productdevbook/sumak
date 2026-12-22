import { describe, expect, it } from "vitest"

import { compileDDL, ddl } from "../../src/ddl.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { insertIdOf, isInsertStatement } from "../../src/driver/insert-id.ts"
import type { DriverCallOptions, QueryEvent, Row } from "../../src/driver/types.ts"
import { mysql2Driver } from "../../src/drivers/mysql2.ts"
import type { Mysql2Queryable, Mysql2QueryOptions } from "../../src/drivers/mysql2.ts"
import { ResultDecodeError } from "../../src/errors.ts"
import { coalesce, jsonAgg } from "../../src/mysql.ts"
import { operationOf } from "../../src/otel.ts"
import { scalar } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, json, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text(), meta: json() },
    posts: { id: serial().primaryKey(), userId: integer(), title: text() },
  },
})

const PREFIX = "SET STATEMENT group_concat_max_len=4294967295 FOR "
const PACKET = "@@max_allowed_packet AS `sumak_packet`"

function answering(rows: Row[], maria = true) {
  const calls: (DriverCallOptions | undefined)[] = []
  const db = sumak({
    dialect: mysqlDialect(maria ? { flavor: "mariadb" } : {}),
    schema,
    driver: mockDriver("mysql", {
      async query(_sql: string, _params: readonly unknown[], options?: DriverCallOptions) {
        calls.push(options)
        return rows.map((row) => ({ ...row }))
      },
      async execute() {
        return { affected: 0 }
      },
      async *stream() {
        for (const row of rows) yield { ...row }
      },
    }),
  })
  return { db, calls }
}

const { db } = answering([])
const ids = () => db.selectFrom("posts").select(({ posts }) => ({ ids: jsonAgg(posts.id) }))

describe("a MariaDB statement with jsonAgg", () => {
  it("lifts group_concat_max_len and returns the packet size", () => {
    expect(ids().toSQL().sql).toBe(
      `${PREFIX}SELECT JSON_ARRAYAGG(\`id\`) AS \`ids\`, ${PACKET} FROM \`posts\``,
    )
  })

  it("returns the packet size through the derived table of distinctOn()", () => {
    const q = db
      .selectFrom("posts")
      .select(({ posts }) => ({ title: posts.title, ids: jsonAgg(posts.id) }))
      .groupBy("title", "userId")
      .distinctOn("title")
      .orderBy("title")
    expect(q.toSQL().sql).toBe(
      `${PREFIX}SELECT \`title\`, \`ids\`, \`sumak_packet\` FROM (SELECT \`title\` AS \`title\`, JSON_ARRAYAGG(\`id\`) AS \`ids\`, ${PACKET}, \`title\` AS \`sumak_o0\`, ROW_NUMBER() OVER (PARTITION BY \`title\`) AS \`sumak_rn\` FROM \`posts\` GROUP BY \`title\`, \`userId\`) AS \`sumak_d\` WHERE (\`sumak_rn\` = 1) ORDER BY \`sumak_o0\` ASC`,
    )
  })

  it("is guarded in the pretty and the debug text", () => {
    const pretty = ids().toSQL({ pretty: true }).sql
    expect(pretty).toBe(
      `${PREFIX}SELECT JSON_ARRAYAGG(\`id\`) AS \`ids\`, ${PACKET}\nFROM \`posts\``,
    )
    const one = ids().where(({ posts }) => posts.id.eq(1))
    expect(one.toDebugSQL()).toBe(
      `${PREFIX}SELECT JSON_ARRAYAGG(\`id\`) AS \`ids\`, ${PACKET} FROM \`posts\` WHERE (\`id\` = 1)`,
    )
  })

  it("lifts group_concat_max_len when a raw statement embeds the aggregate", () => {
    expect(db.raw`SELECT ${scalar(ids())} AS x`.toSQL().sql).toBe(
      `${PREFIX}SELECT (SELECT JSON_ARRAYAGG(\`id\`) AS \`ids\` FROM \`posts\`) AS x`,
    )
    expect(db.raw`SELECT 1 AS x`.toSQL().sql).toBe("SELECT 1 AS x")
  })

  it("adds the packet size once, to the outer select of a nested aggregate", () => {
    expect(
      db
        .selectFrom("users")
        .select({ posts: scalar(ids()) })
        .toSQL().sql,
    ).toBe(
      `${PREFIX}SELECT (SELECT JSON_ARRAYAGG(\`id\`) AS \`ids\` FROM \`posts\`) AS \`posts\`, ${PACKET} FROM \`users\``,
    )
  })

  it("adds it to every operand of a set operation", () => {
    expect(ids().unionAll(ids()).unionAll(ids()).toSQL().sql).toBe(
      PREFIX +
        Array(3)
          .fill(`SELECT JSON_ARRAYAGG(\`id\`) AS \`ids\`, ${PACKET} FROM \`posts\``)
          .join(" UNION ALL "),
    )
  })

  it("prefixes a write and leaves its source alone", () => {
    expect(
      db
        .insertInto("users")
        .fromSelect(
          ["meta"],
          db.selectFrom("posts").select(({ posts }) => ({ meta: jsonAgg(posts.id) })),
        )
        .toSQL().sql,
    ).toBe(
      `${PREFIX}INSERT INTO \`users\` (\`meta\`) SELECT JSON_ARRAYAGG(\`id\`) AS \`meta\` FROM \`posts\``,
    )
  })

  it("prefixes EXPLAIN without changing its rows", () => {
    expect(db.compile({ type: "explain", statement: ids().build() }).sql).toBe(
      `${PREFIX}EXPLAIN SELECT JSON_ARRAYAGG(\`id\`) AS \`ids\` FROM \`posts\``,
    )
  })

  it("leaves the query of a view as it is", () => {
    expect(compileDDL(db, ddl(db).createView("v").asSelect(ids().build()).build()).sql).toBe(
      "CREATE VIEW `v` AS SELECT JSON_ARRAYAGG(`id`) AS `ids` FROM `posts`",
    )
  })

  it("changes nothing on MySQL, or without a JSON aggregate", () => {
    const mysql = answering([], false).db
    expect(
      mysql
        .selectFrom("posts")
        .select(({ posts }) => ({ ids: jsonAgg(posts.id) }))
        .toSQL().sql,
    ).toBe("SELECT JSON_ARRAYAGG(`id`) AS `ids` FROM `posts`")
    expect(db.selectFrom("posts").select("id").toSQL().sql).toBe("SELECT `id` FROM `posts`")
  })
})

describe("the rows of a guarded statement", () => {
  const packet = 64
  const rowOf = (size: number): Row => ({
    ids: JSON.stringify(["x".repeat(size - 4)]),
    sumak_packet: packet,
  })
  const run = (row: Row) => {
    const { db: maria } = answering([row])
    return maria
      .selectFrom("posts")
      .select(({ posts }) => ({ ids: jsonAgg(posts.title) }))
      .one()
  }

  it("come back without the packet size, parsed", async () => {
    expect(await run(rowOf(20))).toEqual({ ids: ["x".repeat(16)] })
    expect(await run({ ids: null, sumak_packet: packet })).toEqual({ ids: null })
    expect(await run({ ids: '["9007199254740993",1]', sumak_packet: packet })).toEqual({
      ids: ["9007199254740993", 1],
    })
  })

  it("are refused from 8 bytes below the packet size, counted in bytes", async () => {
    expect(await run(rowOf(packet - 9))).toEqual({ ids: ["x".repeat(packet - 13)] })
    const error = await run(rowOf(packet - 8)).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ResultDecodeError)
    expect((error as ResultDecodeError).column).toBe("ids")
    expect((error as ResultDecodeError).message).toBe(
      'column "ids" could not be decoded by the "json" codec: the JSON aggregate reached max_allowed_packet (64 bytes), where MariaDB cuts it; aggregate fewer rows or raise max_allowed_packet',
    )
    await expect(
      run({ ids: JSON.stringify(["é".repeat(30)]), sumak_packet: packet }),
    ).rejects.toBeInstanceOf(ResultDecodeError)
  })

  it("are refused when the cut text is not JSON", async () => {
    await expect(run({ ids: '["ab', sumak_packet: packet })).rejects.toBeInstanceOf(
      ResultDecodeError,
    )
  })

  it("are checked through a derived table, coalesce and a subquery, and leave text alone", async () => {
    const long = "y".repeat(80)
    const cut = `["${"x".repeat(80)}"]`
    const { db: maria, calls } = answering([{ out: cut, name: long, sumak_packet: packet }])
    const agg = maria.selectFrom("posts").select(({ posts }) => ({ list: jsonAgg(posts.title) }))
    const queries = [
      maria.selectFrom(agg.as("t")).select(({ t }) => ({ out: t.list })),
      maria.selectFrom("users").select({ out: scalar(agg) }),
      maria
        .selectFrom("posts")
        .select(({ posts }) => ({ out: coalesce(jsonAgg(posts.title), sql<string[]>`'[]'`) })),
    ]
    for (const query of queries) {
      await expect(query.many()).rejects.toBeInstanceOf(ResultDecodeError)
      expect(calls.at(-1)?.hints).toEqual({ jsonText: ["out"] })
    }
    const named = answering([{ out: "[1]", name: long, sumak_packet: packet }]).db
    const rows = await named
      .selectFrom("users")
      .select(({ users }) => ({ name: users.name, out: scalar(ids()) }))
      .many()
    expect(rows).toEqual([{ name: long, out: [1] }])
  })

  it("are checked when only a later operand of a set operation aggregates", async () => {
    const cut = `["${"x".repeat(80)}"]`
    const { db: maria, calls } = answering([{ meta: cut, sumak_packet: packet }])
    const plain = maria.selectFrom("users").select("meta")
    const agg = maria
      .selectFrom("posts")
      .select(({ posts }) => ({ meta: jsonAgg(posts.title) })) as never
    for (const query of [
      plain.unionAll(agg),
      plain.unionAll(agg).unionAll(plain),
      maria.selectFrom("users").select({ meta: scalar(plain.unionAll(agg).limit(1)) }),
    ]) {
      await expect(query.many()).rejects.toBeInstanceOf(ResultDecodeError)
      expect(calls.at(-1)?.hints).toEqual({ jsonText: ["meta"] })
    }
  })

  it("come back without the packet size from executeCompiled", async () => {
    const { db: maria } = answering([{ ids: [1, 2], sumak_packet: packet }])
    const query = maria.selectFrom("posts").select(({ posts }) => ({ ids: jsonAgg(posts.id) }))
    expect(await maria.executeCompiled(query.toSQL())).toEqual([{ ids: [1, 2] }])
  })

  it("are checked in a compiled query and a stream", async () => {
    const { db: maria } = answering([rowOf(packet)])
    const query = maria.selectFrom("posts").select(({ posts }) => ({ ids: jsonAgg(posts.title) }))
    await expect(query.toCompiled().many({})).rejects.toBeInstanceOf(ResultDecodeError)
    await expect(
      (async () => {
        for await (const _ of query.stream()) expect.unreachable()
      })(),
    ).rejects.toBeInstanceOf(ResultDecodeError)
  })
})

describe("mysql2Driver with hints for JSON", () => {
  it("asks for JSON as text and parses the columns that are not listed", async () => {
    const sent: Mysql2QueryOptions[] = []
    const client = {
      async query(options: Mysql2QueryOptions) {
        sent.push(options)
        return [
          [{ ids: "[1]", meta: '{"n":9007199254740993}', doc: "[2]", name: "[3]", none: null }],
          [
            { name: "ids", columnType: 252, extendedFormat: "json" },
            { name: "meta", columnType: 252, extendedFormat: "json" },
            { name: "doc", columnType: 245 },
            { name: "name", columnType: 252 },
            { name: "none", columnType: 245 },
          ],
        ]
      },
    } as unknown as Mysql2Queryable
    const driver = mysql2Driver(client)
    expect(await driver.query("SELECT 1", [], { hints: { jsonText: ["ids"] } })).toEqual([
      { ids: "[1]", meta: { n: "9007199254740993" }, doc: [2], name: "[3]", none: null },
    ])
    await driver.query("SELECT 1", [])
    expect(sent.map((o) => o.jsonStrings)).toEqual([true, undefined])
  })

  it("parses a json column of MariaDB that mysql2 did not see as JSON, and no other", async () => {
    const answer = (row: Row, extendedFormat?: string) =>
      sumak({
        dialect: mysqlDialect({ flavor: "mariadb" }),
        schema,
        driver: mysql2Driver({
          query: async () => [
            [{ ...row }],
            [
              { name: "name", columnType: 252 },
              { name: "meta", columnType: 252, extendedFormat },
            ],
          ],
        }),
      })
        .selectFrom("users")
        .select("name", "meta")
        .one()
    expect(await answer({ name: "[3]", meta: '{"n":[1]}' })).toEqual({
      name: "[3]",
      meta: { n: [1] },
    })
    expect(await answer({ name: "a", meta: null })).toEqual({ name: "a", meta: null })
    // mysql2 parsed this one: the value is the JSON string "5".
    expect(await answer({ name: "a", meta: "5" }, "json")).toEqual({ name: "a", meta: "5" })
  })
})

describe("readers of the statement text", () => {
  it("the event of a guarded aggregate says SELECT", async () => {
    const events: QueryEvent[] = []
    const db = sumak({
      dialect: mysqlDialect({ flavor: "mariadb" }),
      schema,
      driver: mockDriver("mysql", {
        query: async () => [],
        execute: async () => ({ affected: 0 }),
      }),
      onQuery: (event) => void events.push(event),
    })
    await db
      .selectFrom("users")
      .select(({ users }) => ({ ids: jsonAgg(users.id) }))
      .many()
    expect(events[0]).toMatchObject({ sql: expect.stringContaining(PREFIX) })
    expect(operationOf(events[0]!)).toBe("SELECT")
  })

  it("look behind the SET STATEMENT prefix", () => {
    expect(isInsertStatement(`${PREFIX}INSERT INTO t SELECT 1`)).toBe(true)
    expect(isInsertStatement(`${PREFIX}UPDATE t SET a = 1`)).toBe(false)
    expect(insertIdOf(3)).toBe(3)
  })
})
