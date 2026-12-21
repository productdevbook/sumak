import { afterAll, beforeAll, it } from "vitest"

import { integer, json } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { describeLive, expectSameRows, openLive, openPglite } from "../emulation.ts"
import type { Live } from "../emulation.ts"

const schema = defineSchema({ tables: { ej_rows: { id: integer().notNull(), d: json<any>() } } })

describeLive("JSON access", ["mssql"], (engine) => {
  let live: Live
  let pg: Live

  beforeAll(async () => {
    pg = await openPglite(schema)
    live = await openLive(engine, "sumak_emulation_json", schema)
    const documents = [
      '{"s":"text","n":1.5,"t":true,"f":false,"z":null,"o":{"a":{"b":[10,"x",null]},"0":"zero"},"l":[1,{"k":"v"}]}',
      `{"s":"${"é".repeat(5000)}","o":{"a":${JSON.stringify('q"\\\n')}}}`,
      '{"o":[{"a":1},[2,3]],"q\\"k":1,"b\\\\s":2,"it\'s":3}',
      '[7,[8,9],{"a":"in array"}]',
      '{"0":"member"}',
      '\n [{"a":"after a blank"}]',
      '"scalar"',
      "5",
      "null",
    ]
    for (const [target, type] of [
      [pg, "json"],
      [live, "nvarchar(max)"],
    ] as const) {
      await target.exec(`CREATE TABLE ej_rows (id int NOT NULL, d ${type})`)
      for (const [id, d] of documents.entries()) {
        const literal = `${target === live ? "N" : ""}'${d.replaceAll("'", "''")}'`
        await target.exec(`INSERT INTO ej_rows VALUES (${id}, ${literal})`)
      }
      await target.exec(`INSERT INTO ej_rows VALUES (${documents.length}, NULL)`)
    }
  })
  afterAll(() => live.close())

  const reads: [string, (d: any) => any][] = [
    ["a key", (d) => d.at("s")],
    ["a number", (d) => d.at("n")],
    ["true", (d) => d.at("t")],
    ["false", (d) => d.at("f")],
    ["null", (d) => d.at("z")],
    ["an object", (d) => d.at("o")],
    ["an array", (d) => d.at("l")],
    ["a missing key", (d) => d.at("missing")],
    ["a key in another case", (d) => d.at("S")],
    ["text of a string", (d) => d.text("s")],
    ["text of a number", (d) => d.text("n")],
    ["text of a boolean", (d) => d.text("t")],
    ["text of null", (d) => d.text("z")],
    ["text of an object", (d) => d.text("o")],
    ["text of an array", (d) => d.text("l")],
    ["a chain", (d) => d.at("o").at("a").text("b")],
    ["an index", (d) => d.at("o").at("a").at("b").text("1")],
    ["an index of the document", (d) => d.at("0")],
    ["a chain through an index", (d) => d.at("1").text("0")],
    ["a member of an array element", (d) => d.at("l").at("1").at("k")],
    ["a path", (d) => d.atPath("o.a.b")],
    ["text at a path", (d) => d.textPath("l.1.k")],
    ["a path that ends in digits", (d) => d.textPath("o.0")],
    ["a path through digits", (d) => d.textPath("o.0.a")],
    ["a key with a quote", (d) => d.text('q"k')],
    ["a key with a backslash", (d) => d.text("b\\s")],
    ["a key with an apostrophe", (d) => d.text("it's")],
  ]

  it.each(reads)("reads %s", async (_name, read) => {
    await expectSameRows(live, pg, (db) =>
      db
        .selectFrom("ej_rows")
        .select(({ ej_rows }: any) => ({ id: ej_rows.id, v: read(ej_rows.d) }))
        .orderBy("id"),
    )
  })

  it("filters and sorts by a text value", async () => {
    await expectSameRows(live, pg, (db) =>
      db
        .selectFrom("ej_rows")
        .select("id")
        .where(({ ej_rows }: any) => ej_rows.d.at("o").at("a").at("b").text("1").eq("x"))
        .orderBy(({ ej_rows }: any) => ej_rows.d.text("s").asc()),
    )
  })
})
