import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import {
  compare,
  compareDdl,
  declaredNames,
  hasExpectations,
  instrument,
  isSql,
  preludeImports,
  readPage,
  staticProblems,
  statementsOf,
} from "../../scripts/docs-snippets.ts"

const fence = (info: string, ...code: string[]): string => ["```" + info, ...code, "```"].join("\n")
const snippet = (...code: string[]) => readPage("PAGE.md", fence("ts", ...code)).snippets[0]!

describe("the pages", () => {
  it.each(["README.md", "MIGRATION.md"])("%s has no structural problem", (name) => {
    const page = readPage(name, readFileSync(name, "utf8"))
    expect([...page.problems, ...page.snippets.flatMap(staticProblems)]).toEqual([])
    expect(page.snippets.length).toBeGreaterThan(30)
    expect(page.snippets.filter(hasExpectations).length).toBeGreaterThan(5)
  })
})

describe("readPage", () => {
  it("reads ts and ts norun, skips ts old and other languages, and keeps the line", () => {
    const page = readPage(
      "PAGE.md",
      ["# Title", fence("ts", "a()"), fence("ts old", "b()"), fence("sql", "c"), ""]
        .concat(fence("ts norun", "d()"))
        .join("\n"),
    )
    expect(page.problems).toEqual([])
    expect(page.snippets.map((s) => [s.kind, s.line, s.code])).toEqual([
      ["ts", 3, "a()"],
      ["ts norun", 13, "d()"],
    ])
  })

  it("puts a prelude in force from its fence on, on top of the one before", () => {
    const page = readPage(
      "PAGE.md",
      [
        "<!-- docs:prelude one -->",
        "",
        fence("ts", "const schema = 1"),
        "<!-- docs:prelude two",
        "const db = schema",
        "-->",
        fence("ts", "db"),
        "<!-- docs:use one -->",
        fence("ts", "schema"),
        "<!-- docs:use none -->",
        fence("ts", "0"),
      ].join("\n"),
    )
    expect(page.problems).toEqual([])
    expect(page.snippets.map((s) => s.prelude)).toEqual([undefined, "two", "one", undefined])
    expect(page.preludes.get("two")).toMatchObject({
      parent: "one",
      parts: [{ line: 7, code: "const db = schema" }],
    })
  })

  it("gives a hidden set-up and a file to the next fence only", () => {
    const { snippets } = readPage(
      "PAGE.md",
      [
        "<!-- docs:setup",
        "const id = 1",
        "-->",
        "<!-- docs:file src/schema.ts",
        "export const catalog = 1",
        "-->",
        "",
        fence("ts", "id"),
        fence("ts", "0"),
      ].join("\n"),
    )
    expect(snippets[0]).toMatchObject({
      setup: { line: 2, code: "const id = 1" },
      files: [{ path: "src/schema.ts", code: "export const catalog = 1" }],
    })
    expect(snippets[1]).toMatchObject({ setup: undefined, files: [] })
  })

  it("names the line of what it cannot use", () => {
    const text = [
      "<!-- docs:setup",
      "const id = 1",
      "-->",
      "Some prose.",
      "<!-- docs:use missing -->",
      "<!-- docs:unknown x -->",
      "<!-- docs:prelude a b -->",
      fence("typescript", "x"),
      fence("ts nocheck", "x"),
    ].join("\n")
    expect(readPage("PAGE.md", text).problems).toEqual([
      "PAGE.md:4: a docs: comment above must be followed by a ts fence",
      'PAGE.md:5: there is no prelude "missing" above this line',
      'PAGE.md:6: cannot read "<!-- docs:unknown x -->"',
      'PAGE.md:7: cannot read "<!-- docs:prelude a b -->"',
      'PAGE.md:8: a TypeScript fence is "ts", "ts norun" or "ts old" and is not indented',
      'PAGE.md:11: a TypeScript fence is "ts", "ts norun" or "ts old" and is not indented',
    ])
  })
})

describe("statementsOf", () => {
  it("reads the SQL and the parameters below each statement", () => {
    const [first, second, third] = statementsOf(
      [
        'db.selectFrom("users")',
        "  .where(() => x) // =",
        "  .toSQL()",
        "// SELECT *",
        '//   FROM "users"',
        "// params: [1]",
        "",
        "// A note",
        "db.compile(tx.commit()) // COMMIT",
        "",
        "find({ id: 1 })",
        "// { sql: 'SELECT 1', params: [1] }",
      ].join("\n"),
      10,
    )
    expect(first).toMatchObject({
      line: 10,
      kind: "value",
      expected: [{ line: 13, engines: [], sql: 'SELECT * FROM "users"', params: "[1]" }],
    })
    expect(second).toMatchObject({
      code: "db.compile(tx.commit())",
      expected: [{ line: 18, sql: "COMMIT", params: undefined }],
    })
    expect(third!.expected).toEqual([{ line: 21, engines: [], sql: "SELECT 1", params: "[1]" }])
  })

  it("reads a label for each database it names", () => {
    const [query, schema] = statementsOf(
      [
        "db.x().toSQL()",
        '// SELECT "id"',
        "// MySQL:      SELECT `id`",
        "// params: [2]",
        "",
        "const schema = defineSchema({",
        "  tables: {},",
        "})",
        '// PostgreSQL, SQL Server: "id" integer',
      ].join("\n"),
    )
    expect(query!.expected).toEqual([
      { line: 2, engines: [], sql: 'SELECT "id"', params: undefined },
      { line: 3, engines: ["mysql"], sql: "SELECT `id`", params: "[2]" },
    ])
    expect(schema).toMatchObject({
      kind: "declaration",
      name: "schema",
      expected: [{ engines: ["pg", "mssql"], sql: '"id" integer' }],
    })
  })
})

describe("isSql", () => {
  it.each([
    'SELECT "id" FROM "users"',
    '(SELECT "id" FROM "a" UNION SELECT 1) INTERSECT SELECT 2',
    'WITH RECURSIVE "chain" AS (SELECT 1) SELECT 2',
    "UPDATE `users` SET a = 1",
    "DELETE FROM [users]",
    "CREATE TABLE IF NOT EXISTS t (id int)",
    "BEGIN",
    "COMMIT AND CHAIN",
    'SAVEPOINT "sp1"',
  ])("%s", (text) => expect(isSql(text)).toBe(true))

  it.each([
    "SELECT",
    "INSERT / UPDATE / DELETE without RETURNING",
    "INSERT ... SELECT: the columns are checked",
    "DELETE ... USING, on every database",
    "RETURNING: the row type is what you name",
    "Restore",
  ])("not: %s", (text) => expect(isSql(text)).toBe(false))
})

describe("staticProblems", () => {
  it("fails a .toSQL() statement that no SQL comment follows", () => {
    expect(staticProblems(snippet("const a = 1", "", "db.x()", "  .toSQL()", "// a note"))).toEqual(
      ["PAGE.md:4: this statement ends in .toSQL() and no SQL comment follows it"],
    )
  })

  it("fails an SQL comment that no statement would be compared with", () => {
    expect(staticProblems(snippet("// MySQL: START TRANSACTION", "db.x()"))).toEqual([
      "PAGE.md:2: this SQL comment does not directly follow a statement",
    ])
    expect(staticProblems(snippet("if (a) b()", "// SELECT 1"))).toEqual([
      "PAGE.md:3: this SQL comment follows a statement that has no value",
    ])
  })

  it("leaves a norun block alone", () => {
    const { snippets } = readPage("PAGE.md", fence("ts norun", "db.x().toSQL()"))
    expect(staticProblems(snippets[0]!)).toEqual([])
    expect(hasExpectations(snippets[0]!)).toBe(false)
  })
})

describe("preludes", () => {
  it("finds every name a snippet declares", () => {
    const names = declaredNames(
      [
        'import sql from "mssql"',
        'import { a, type B, c as d } from "x"',
        'import * as all from "y"',
        "const { rows, total: count } = await page()",
        "async function run() {}",
        "type Row = { inner: 1 }",
        "db.x((shadowed) => shadowed)",
      ].join("\n"),
    )
    expect([...names].toSorted()).toEqual(
      ["B", "Row", "a", "all", "count", "d", "rows", "run", "sql"].toSorted(),
    )
  })

  it("imports what the snippet uses and does not declare, the nearest prelude first", () => {
    const { preludes } = readPage(
      "PAGE.md",
      [
        "<!-- docs:prelude one",
        "const schema = 1",
        "const db = 1",
        "const unused = 1",
        "-->",
        "<!-- docs:prelude two",
        "const schema = 2",
        "-->",
      ].join("\n"),
    )
    const imports = (code: string) => preludeImports(code, "two", preludes, (n) => `./${n}.ts`)
    expect(imports("db.x(schema)")).toBe(
      'import { schema } from "./two.ts";import { db } from "./one.ts"',
    )
    expect(imports("const db = x(schema)")).toBe('import { schema } from "./two.ts"')
    expect(imports("mydb.x()")).toBe("")
  })
})

describe("instrument", () => {
  it("hands each compared statement over and moves no line", () => {
    const code = [
      "const a = 1",
      'db.selectFrom("users")',
      "  .toSQL() // SELECT 1",
      "const schema = s()",
      "// SQLite: x",
      "last()",
    ]
    expect(instrument(snippet(...code)).split("\n")).toEqual([
      "const a = 1",
      'await $docs.value(3, (db) => (db.selectFrom("users")',
      "  .toSQL()), () => db);",
      "const schema = s(); await $docs.declared(5, schema);",
      "// SQLite: x",
      "last()",
    ])
  })
})

describe("compare", () => {
  const expected = (sql: string, params?: string) => ({ line: 7, engines: [], sql, params })

  it("ignores the kind of white space, and nothing else", () => {
    const same = { sql: 'SELECT  "id"\n FROM t', params: [1n, "a"] }
    expect(compare("PAGE.md", expected('SELECT "id" FROM t', '["1n", "a"]'), same)).toEqual([])
    expect(compare("PAGE.md", expected('SELECT "ID" FROM t', '["1n","a"]'), same)).toEqual([
      'PAGE.md:7: the SQL differs\n  comment: SELECT "ID" FROM t\n  printed: SELECT "id" FROM t',
    ])
  })

  it("wants a params line exactly when there are parameters", () => {
    expect(compare("PAGE.md", expected("SELECT 1"), { sql: "SELECT 1", params: [] })).toEqual([])
    expect(compare("PAGE.md", expected("SELECT 1"), { sql: "SELECT 1", params: [2] })).toEqual([
      "PAGE.md:7: the parameters differ\n  comment: no params line\n  printed: params: [2]",
    ])
    expect(compare("PAGE.md", expected("X", "[1]"), { sql: "X", params: ["1"] })).toHaveLength(1)
  })

  it("finds a column in the DDL of a schema", () => {
    const ddl = ['CREATE TABLE "t" ("id" integer)']
    expect(compareDdl("PAGE.md", expected('"id" integer'), "pg", ddl)).toEqual([])
    expect(compareDdl("PAGE.md", expected('"id" text'), "pg", ddl)[0]).toContain(
      "PAGE.md:7: no DDL of this schema contains the comment (pg)",
    )
  })
})
