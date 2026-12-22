import { describe, expect, it } from "vitest"

import { filterIntrospected } from "../../src/introspect/filter.ts"
import { findSearchTables, introspectSearchTables } from "../../src/introspect/fts5.ts"
import { generateSchemaCode } from "../../src/introspect/generate.ts"
import type { IntrospectedColumn, IntrospectedSchema } from "../../src/introspect/types.ts"

const column = (name: string, dataType = "text", isPrimaryKey = false): IntrospectedColumn => ({
  name,
  dataType,
  nullable: !isPrimaryKey,
  isPrimaryKey,
  isUnique: false,
})
const posts = { name: "posts", columns: [column("id", "serial", true), column("body")] }

const read = (args: string, plain = [posts]) => {
  const warnings: string[] = []
  const { found } = findSearchTables([
    { name: "s", sql: `create virtual table if not exists main.[s] using FTS5(${args})` },
  ])
  return { tables: introspectSearchTables(found, plain, warnings), warnings }
}

describe("the text of an FTS5 table", () => {
  it("gives its columns and options in every way SQLite takes them", () => {
    const { tables, warnings } = read(
      `body, "odd ""name" unindexed, [c d], tokenize = "unicode61 tokenchars '-,'", prefix='2 3', prefix=4, detail=none, columnsize = 0`,
    )
    expect(warnings).toEqual([])
    expect(tables[0]!.columns.map((c) => c.name)).toEqual(["body", 'odd "name', "c d"])
    expect(tables[0]!.fts5).toEqual({
      unindexed: ['odd "name'],
      tokenize: "unicode61 tokenchars '-,'",
      prefix: [2, 3, 4],
      detail: "none",
      columnsize: false,
    })
  })

  it("names the key of the table it indexes, also when it says rowid", () => {
    const fts5 = { content: "posts", contentRowid: "id" }
    expect(read("body, content='posts', content_rowid='id'").tables[0]!.fts5).toEqual(fts5)
    expect(read("body, content=Posts").tables[0]!.fts5).toEqual(fts5)
  })

  it("is left out when a schema cannot say it", () => {
    expect(read("body, content=''")).toEqual({
      tables: [],
      warnings: ['FTS5 table "s" is left out: it is contentless, so its columns return NULL'],
    })
    expect(read("body, content=gone").warnings[0]).toContain("is not a table of the database")
    expect(read("other, content=posts").warnings[0]).toContain('has no column "other"')
    const keyless = [{ name: "posts", columns: [column("body")] }]
    expect(read("body, content=posts", keyless).warnings[0]).toContain("is not one of its columns")
    const beyond = read("body, locale=1")
    expect(beyond.tables).toHaveLength(1)
    expect(beyond.warnings).toEqual(['FTS5 table "s": locale=1 is left out'])
  })

  it("is not that of another virtual table, and its shadow tables are known", () => {
    const { found, shadows } = findSearchTables([
      { name: "r", sql: "CREATE VIRTUAL TABLE r USING rtree(id, a, b)" },
      { name: "t", sql: "CREATE TABLE t (using text, fts5 text)" },
      { name: "s", sql: "CREATE VIRTUAL TABLE s USING fts5(a)" },
    ])
    expect(found.map((t) => t.name)).toEqual(["s"])
    expect([...shadows]).toEqual(["s_data", "s_idx", "s_content", "s_docsize", "s_config"])
  })
})

const schema: IntrospectedSchema = {
  dialect: "sqlite",
  tables: [
    posts,
    { name: "s", columns: [column("body")], fts5: { content: "posts", contentRowid: "id" } },
    {
      name: "own",
      columns: [column("a"), column("b")],
      fts5: { unindexed: ["b"], prefix: [2], detail: "none", columnsize: false },
    },
  ],
}

it("is written as fts5()", () => {
  expect(generateSchemaCode(schema)).toBe(`import { serial, text } from "sumak"
import { fts5 } from "sumak/sqlite"

export const tables = {
  posts: {
    id: serial().primaryKey(),
    body: text(),
  },
  s: fts5("s", {
    body: text(),
  }, { content: "posts" }),
  own: fts5("own", {
    a: text(),
    b: text(),
  }, { unindexed: ["b"], prefix: [2], detail: "none", columnsize: false }),
} as const
`)
})

it("goes with the table it indexes when that is excluded", () => {
  const kept = filterIntrospected(schema, { exclude: ["posts"] })
  expect(kept.tables.map((t) => t.name)).toEqual(["own"])
  expect(kept.warnings).toEqual([
    'FTS5 table "s" indexes the excluded table "posts"; it is left out',
  ])
})
