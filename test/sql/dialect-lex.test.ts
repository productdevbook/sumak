import { describe, expect, it } from "vitest"

import { SQL_FILE_DIALECTS } from "../../src/sql/dialects.ts"
import { assertOneStatement } from "../../src/sql/mssql/one-statement.ts"
import { parseSqlFile, renderSql } from "../../src/sql/parse.ts"
import { SqlFileProblem } from "../../src/sql/problem.ts"

const parse = (dialect: string, text: string) =>
  parseSqlFile(text, SQL_FILE_DIALECTS.get(dialect)!.lex)
const paramsOf = (dialect: string, text: string) =>
  parse(dialect, text).params.map((param) => param.name)

function problemOf(text: string, run: () => unknown): { message: string; at: string } {
  try {
    run()
  } catch (error) {
    if (!(error instanceof SqlFileProblem)) throw error
    return { message: error.message, at: text.slice(error.span.start, error.span.end) }
  }
  throw new Error("no problem was found")
}

describe("what is a parameter", () => {
  it.each([
    ["sqlite", "a string with a backslash", "SELECT 'a\\', :yes, ':no'"],
    ["sqlite", "a quoted name", 'SELECT "a:no", `b:no`, [c:no], :yes'],
    ["sqlite", "a block comment, which does not nest", "SELECT 1 /* /* :no */, :yes"],
    ["mysql", "a string with a backslash", "SELECT 'a\\':no', \"b\\\":no\", :yes"],
    ["mysql", "a comment after #", "SELECT 1 # :no '\n, :yes"],
    ["mysql", "a comment after two dashes and a space", "SELECT 1 -- :no\n, :yes"],
    ["mssql", "a quoted name", 'SELECT "a:no", [b]]:no], :yes'],
    ["mssql", "a nested comment", "SELECT 1 /* /* :no */ :no */, :yes"],
  ])("on %s is not in %s", (dialect, _, text) => {
    expect(paramsOf(dialect, text)).toEqual(["yes"])
  })

  it("on mysql is after two dashes without a space, which subtract", () => {
    expect(paramsOf("mysql", "SELECT 5--:n")).toEqual(["n"])
  })

  it.each([
    ["sqlite", "SELECT ?1", "?1"],
    ["sqlite", "SELECT $x", "$x"],
    ["mysql", "SELECT ?", "?"],
    ["mssql", "SELECT @x", "@x"],
  ])("on %s is not %s", (dialect, text, at) => {
    expect(problemOf(text, () => parse(dialect, text)).at).toBe(at)
  })

  it("on mssql leaves a global variable alone", () => {
    expect(renderSql(parse("mssql", "SELECT @@ROWCOUNT"), () => "").sql).toBe("SELECT @@ROWCOUNT")
  })

  it.each(["/*! DELETE */", "/*!80000 x */", "/*M! x */"])(
    "on mysql is not hidden in %s, which the server runs",
    (comment) => {
      const text = `SELECT 1 ${comment}`
      expect(problemOf(text, () => parse("mysql", text)).message).toBe(
        "the server runs the text of this comment; write it as SQL",
      )
    },
  )
})

describe("one statement on SQL Server, where no semicolon divides two", () => {
  it.each([
    "SELECT a FROM t UNION ALL SELECT b FROM u",
    "WITH a AS (SELECT 1 AS x) SELECT x FROM a",
    "INSERT INTO t (a) OUTPUT inserted.id SELECT a FROM u",
    "INSERT INTO t (a) VALUES (1)",
    "SELECT a FROM t INNER MERGE JOIN u ON 1 = 1",
    "MERGE INTO t USING u ON t.id = u.id WHEN MATCHED THEN UPDATE SET a = 1 WHEN NOT MATCHED THEN INSERT (a) VALUES (1)",
    "UPDATE t SET a = (SELECT 1)",
  ])("is %s", (text) => {
    expect(() => assertOneStatement(parse("mssql", text))).not.toThrow()
  })

  it.each([
    ["SELECT 1 AS a DELETE FROM t", "DELETE"],
    ["SELECT 1 AS a SELECT 2 AS b", "SELECT"],
    ["DELETE FROM t SELECT 2 AS b", "SELECT"],
    ["INSERT INTO t (a) VALUES (1) SELECT 2 AS b", "SELECT"],
    ["SELECT 1 AS a EXEC p", "EXEC"],
    ["SELECT 1 AS a DROP TABLE t", "DROP"],
  ])("is not %s", (text, at) => {
    expect(problemOf(text, () => assertOneStatement(parse("mssql", text))).at).toBe(at)
  })
})
