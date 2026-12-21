import { describe, expect, it } from "vitest"

import type { Driver, Row } from "../../src/driver/types.ts"
import { ResultDecodeError } from "../../src/errors.ts"
import { jsonArrayFrom, jsonObjectFrom, scalar } from "../../src/index.ts"
import { jsonAgg, jsonElements, unnest } from "../../src/pg.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"
import { engines, schema } from "../query/json-from-cases.ts"
import type { EngineName } from "../query/json-from-cases.ts"

const setup = (engine: EngineName, rows: Row[]) => {
  const hints: unknown[] = []
  const driver: Driver = mockDriver(engines[engine].name, {
    connection: "single",
    async query(_sql, _params, options) {
      hints.push(options?.hints)
      return rows
    },
    async execute() {
      return { affected: 0 }
    },
  })
  const db = sumak({ dialect: engines[engine] as (typeof engines)["pg"], schema, driver })
  const files = db.selectFrom("files").select("id", "raw", "meta")
  return {
    db,
    hints,
    query: db.selectFrom("users").select({ all: jsonArrayFrom(files), one: jsonObjectFrom(files) }),
  }
}

const file = () => ({ id: "9007199254740993", raw: "00FF", meta: { a: 1 } })
const decoded = { id: 9007199254740993n, raw: new Uint8Array([0, 255]), meta: { a: 1 } }

describe("decoding nested rows", () => {
  it("decodes a parsed value and a text the same way", async () => {
    expect(await setup("pg", [{ all: [file()], one: file() }]).query.many()).toEqual([
      { all: [decoded], one: decoded },
    ])
    expect(
      await setup("sqlite", [{ all: JSON.stringify([file()]), one: null }]).query.many(),
    ).toEqual([{ all: [decoded], one: null }])
  })

  it("decodes them in db.batch() as well", async () => {
    const { db, query } = setup("pg", [{ all: [file()], one: null }])
    expect(await db.batch([query])).toEqual([[{ all: [decoded], one: null }]])
  })

  it("reads the infinite floats SQLite and PostgreSQL print", async () => {
    const files = [{ ratio: "Inf" }, { ratio: "-Inf" }, { ratio: "-Infinity" }, { ratio: "0.5" }]
    const { db } = setup("sqlite", [{ all: JSON.stringify(files) }])
    const rows = await db
      .selectFrom("files")
      .select({ all: jsonArrayFrom(db.selectFrom("files").select("ratio")) })
      .many()
    expect(rows).toEqual([
      { all: [{ ratio: Infinity }, { ratio: -Infinity }, { ratio: -Infinity }, { ratio: 0.5 }] },
    ])
  })

  it("reads a bigint of a scalar subquery exactly", async () => {
    const { db } = setup("pg", [{ all: [{ file: "9007199254740993" }] }])
    const first = db.selectFrom("files").select("id").limit(1)
    const query = db.selectFrom("users").select({
      all: jsonArrayFrom(db.selectFrom("posts").select({ file: scalar(first) })),
    })
    expect(query.toSQL().sql).toContain(`"sumak_t"."file"::text AS "file"`)
    expect(await query.many()).toEqual([{ all: [{ file: 9007199254740993n }] }])
  })

  it("reads the elements of an array column of the outer row", async () => {
    const { db } = setup("pg", [{ all: [{ v: "00ff" }, { v: null }] }])
    const query = db.selectFrom("files").select(({ files }) => ({
      all: jsonArrayFrom(db.selectFrom(unnest(files.chunks).as("c", ["v"])).selectAll()),
    }))
    expect(query.toSQL().sql).toContain(`encode("sumak_t"."v", 'hex') AS "v"`)
    expect(await query.many()).toEqual([{ all: [{ v: new Uint8Array([0, 255]) }, { v: null }] }])
  })

  it("reads the JSON elements of a table function as a flat select does", async () => {
    const elements = [{ a: 1 }, "x", null]
    const from = (engine: EngineName, value: unknown, extra = {}) => {
      const { db } = setup(engine, [{ all: value, ...extra }])
      return db.selectFrom("users").select({
        all: jsonArrayFrom(
          db.selectFrom(jsonElements(elements, { type: "json" }).as("e")).select("value"),
        ),
      })
    }
    const rows = [{ all: elements.map((value) => ({ value })) }]
    expect(await from("pg", rows[0]!.all).many()).toEqual(rows)
    expect(await from("sqlite", JSON.stringify(rows[0]!.all)).many()).toEqual(rows)
    const texts = elements.map((e) => ({ value: e === null ? null : JSON.stringify(e) }))
    const mariadb = from("mariadb", JSON.stringify(texts), { sumak_packet: 1000 })
    expect(mariadb.toSQL().sql).toContain("'value', CAST(`value` AS CHAR)")
    expect(await mariadb.many()).toEqual(rows)
  })

  it("parses a nested MariaDB element once when the other side of a UNION is a JSON aggregate", async () => {
    const texts = ['"1"', "[1,2]"].map((value) => ({ value }))
    const { db } = setup("mariadb", [{ all: JSON.stringify(texts), sumak_packet: 1000 }])
    const aggregate = db.selectFrom("posts").select(({ posts }) => ({ value: jsonAgg(posts.id) }))
    const both = db
      .selectFrom(jsonElements(["1"], { type: "json" }).as("e"))
      .select("value")
      .unionAll(aggregate as never)
      .as("both")
    const rows = await db
      .selectFrom("users")
      .select({ all: jsonArrayFrom(db.selectFrom(both).select("value")) })
      .many()
    expect(rows).toEqual([{ all: [{ value: "1" }, { value: [1, 2] }] }])
  })

  it("keeps the columns SEARCH and CYCLE add when * is written out", () => {
    const { db } = setup("pg", [])
    const tree = db
      .withRecursive(
        "tree",
        db.selectFrom("users").select("id", "managerId"),
        (root) =>
          root
            .selectFrom("users")
            .innerJoin("tree", ({ users, tree: t }) => users.managerId.eq(t.id))
            .select(({ users }) => ({ id: users.id, managerId: users.managerId })),
        { cycle: { columns: ["id"], set: "looped", using: "path" } },
      )
      .selectFrom("tree")
      .selectAll()
    const { sql } = db
      .selectFrom("posts")
      .select({ all: jsonArrayFrom(tree) })
      .toSQL()
    expect(sql).toContain(
      '(SELECT "sumak_t"."id", "sumak_t"."managerId", "sumak_t"."looped", "sumak_t"."path"::text AS "path")',
    )
  })

  it("reads an object MariaDB returns as an array of at most one", async () => {
    const row = (one: unknown) => ({ all: "[]", one: JSON.stringify(one), sumak_packet: 1000 })
    expect(await setup("mariadb", [row([file()]), row([])]).query.many()).toEqual([
      { all: [], one: decoded },
      { all: [], one: null },
    ])
  })

  it("throws for text that is not JSON", async () => {
    await expect(setup("sqlite", [{ all: "[{", one: null }]).query.many()).rejects.toBeInstanceOf(
      ResultDecodeError,
    )
  })

  it("throws for a MariaDB value as long as the packet and never shows the packet column", async () => {
    const all = JSON.stringify([file()])
    const fits = setup("mariadb", [{ all, one: "[]", sumak_packet: all.length + 100 }])
    expect(await fits.query.many()).toEqual([{ all: [decoded], one: null }])
    expect(fits.hints).toEqual([expect.objectContaining({ jsonText: ["all", "one"] })])
    await expect(
      setup("mariadb", [{ all, one: "[]", sumak_packet: all.length }]).query.many(),
    ).rejects.toBeInstanceOf(ResultDecodeError)
  })

  it("removes the packet column from raw compiled queries", async () => {
    const { db, query } = setup("mariadb", [{ all: "[]", one: "[]", sumak_packet: 1000 }])
    const rows = await db.executeCompiled(query.toSQL())
    expect(rows).toEqual([{ all: "[]", one: "[]" }])
  })
})
