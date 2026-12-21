import { afterAll, beforeAll, describe, expect, it } from "vitest"

import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { defineSchema, integer, json, sumak, text } from "../../src/index.ts"
import { jsonElements, jsonEntries } from "../../src/sqlite.ts"
import { liveSqliteDialect } from "../helpers/live-server.ts"

type Raw = BetterSqlite3Database & { close(): void; exec(sql: string): void }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (path: string) => Raw

const schema = defineSchema({
  tables: {
    people: {
      id: integer().primaryKey(),
      name: text().notNull(),
      tags: json<string[]>().notNull(),
      doc: json<Record<string, unknown>>().notNull(),
    },
  },
})

const raw = new Database(":memory:")
const db = sumak({ dialect: liveSqliteDialect(), driver: betterSqlite3Driver(raw), schema })

beforeAll(() => {
  raw.exec(`
    CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT NOT NULL, tags TEXT NOT NULL, doc TEXT NOT NULL);
    CREATE INDEX people_name ON people (name);
    INSERT INTO people VALUES (1, 'ann', '["x","y"]', '{"a":1,"b":"t","c":[1],"d":null,"e":true}');
    INSERT INTO people VALUES (2, 'bob', '[]', '{}');
  `)
})

afterAll(() => {
  raw.close()
})

describe("table functions on SQLite", () => {
  it("a lateral jsonElements() next to columns json_each has too", async () => {
    expect(
      await db
        .selectFrom("people")
        .crossJoinLateral(({ people }) => jsonElements(people.tags, { type: "text" }).as("t"))
        .select("id", "value")
        .orderBy("id")
        .many(),
    ).toEqual([
      { id: 1, value: "x" },
      { id: 1, value: "y" },
    ])
    expect(
      await db
        .selectFrom("people")
        .leftJoinLateral(({ people }) => jsonElements(people.tags, { type: "text" }).as("t"))
        .select("name", "value")
        .where(({ people }) => people.id.eq(2))
        .many(),
    ).toEqual([{ name: "bob", value: null }])
  })

  it("reads each element in its type", async () => {
    const values = async (type: "integer" | "number" | "text" | "json", list: unknown[]) =>
      (await db.selectFrom(jsonElements(list, { type }).as("e")).selectAll().many()).map(
        (r) => r.value,
      )
    expect(await values("integer", [1, 2])).toEqual([1, 2])
    expect(await values("number", [1.5])).toEqual([1.5])
    expect(await values("text", ["a", 1])).toEqual(["a", "1"])
    expect(await values("json", [1, "a", null, true, false, { b: [1] }])).toEqual([
      1,
      "a",
      null,
      true,
      false,
      { b: [1] },
    ])
  })

  it("jsonEntries() returns the parsed members", async () => {
    expect(
      await db
        .selectFrom("people")
        .crossJoinLateral(({ people }) => jsonEntries(people.doc).as("e"))
        .select("name", "key", "value")
        .many(),
    ).toEqual([
      { name: "ann", key: "a", value: 1 },
      { name: "ann", key: "b", value: "t" },
      { name: "ann", key: "c", value: [1] },
      { name: "ann", key: "d", value: null },
      { name: "ann", key: "e", value: true },
    ])
  })
})

describe("hints and WITH options on SQLite", () => {
  it("INDEXED BY uses the index, and an unknown one is an error", async () => {
    const names = (indexedBy: string) =>
      db
        .selectFrom("people", { hints: { sqlite: { indexedBy } } })
        .select("name")
        .where(({ people }) => people.name.eq("ann"))
        .many()
    expect(await names("people_name")).toEqual([{ name: "ann" }])
    await expect(names("missing")).rejects.toMatchObject({
      name: "DbError",
      cause: { message: expect.stringMatching(/no such index/) },
    })
    expect(
      await db
        .selectFrom("people", { hints: { sqlite: { notIndexed: true } } })
        .select("id")
        .orderBy("id")
        .many(),
    ).toEqual([{ id: 1 }, { id: 2 }])
  })

  it.each([true, false])("a CTE with materialized: %s and a column list", async (materialized) => {
    expect(
      await db
        .with("t", db.selectFrom("people").select("id", "name"), {
          materialized,
          columns: ["id", "name"],
        })
        .selectFrom("t")
        .select("name")
        .orderBy("id")
        .many(),
    ).toEqual([{ name: "ann" }, { name: "bob" }])
  })
})
