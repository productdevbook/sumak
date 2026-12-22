import { describe, expect, it } from "vitest"

import { parseSqlFile, renderSql } from "../../src/sql/parse.ts"
import { pgSqlFiles } from "../../src/sql/pg/index.ts"
import { SqlFileProblem } from "../../src/sql/problem.ts"

const parse = (text: string) => parseSqlFile(text, pgSqlFiles.lex)
const paramsOf = (text: string) => parse(text).params.map((param) => param.name)
const render = (text: string) => renderSql(parse(text), (param) => `$${param + 1}`)

function problemIn(text: string): { message: string; at: string } {
  try {
    parse(text)
  } catch (error) {
    if (error instanceof SqlFileProblem) {
      return { message: error.message, at: text.slice(error.span.start, error.span.end) }
    }
    throw error
  }
  throw new Error("no problem was found")
}

describe("what is a parameter on PostgreSQL", () => {
  it("is :name, once per name", () => {
    expect(paramsOf("SELECT :a, :b_2, :a, x+:C FROM t WHERE y=:_d")).toEqual([
      "a",
      "b_2",
      "C",
      "_d",
    ])
  })

  it.each([
    ["a string", "SELECT ':no', 'it''s :no', :yes"],
    ["a string with a backslash", "SELECT 'a\\', :yes, ':no'"],
    ["an escape string", "SELECT E'it\\'s :no', e'\\\\', :yes"],
    ["an escape string over two lines", "SELECT E'a' -- it's\n'it\\'s :no \\' x', :yes"],
    ["a quoted identifier", 'SELECT ":no", "a"":no", :yes'],
    ["a line comment", "SELECT 1 -- :no 'open\n, :yes"],
    ["a block comment", "SELECT 1 /* :no ' */, :yes"],
    ["a nested comment", "SELECT 1 /* a /* :no */ :no */, :yes"],
    ["a dollar quote", "SELECT $$ :no ' $$, $a$ :no $$ :no $a$, :yes"],
    ["a cast", "SELECT x::int, :yes::int, '1'::numeric::text"],
    ["a named argument", "SELECT make_interval(days := :yes, hours :=1)"],
    ["a slice after a number", "SELECT a[1:no], :yes"],
    ["a slice after a name", "SELECT a[lo:no], a[t.lo:no], :yes"],
    ["a slice after a parenthesis or a bracket", "SELECT a[f(x):no], a[b[1]:no], :yes"],
  ])("is not in %s", (_, text) => {
    expect(paramsOf(text)).toEqual(["yes"])
  })

  it("is in a slice where nothing it could bound stands before the colon", () => {
    expect(paramsOf("SELECT a[:lo:hi], a[1 : :hi], a[ :only]")).toEqual(["lo", "hi", "only"])
  })

  it("is after a name outside brackets", () => {
    expect(paramsOf("SELECT a[1], CASE WHEN x THEN:y END")).toEqual(["y"])
  })

  it("ends a dollar quote only at its own tag, and a name may hold a dollar sign", () => {
    expect(paramsOf("SELECT a$b$, :yes, c$b$")).toEqual(["yes"])
  })
})

describe("the statement that is sent", () => {
  it("has a placeholder for each use, and no header, comment around it or semicolon", () => {
    const { sql, order } = render(
      "-- @param a number\n/* about */\nSELECT :a, :b, :a -- inside\n FROM t ; ; -- end\n",
    )
    expect(sql).toBe("SELECT $1, $2, $1 -- inside\n FROM t")
    expect(order).toEqual([0, 1, 0])
  })

  it("keeps a placeholder apart from the word before it", () => {
    const text = "SELECT id FROM users WHERE id > :n LIMIT:n"
    const { sql, original } = render(text)
    expect(sql).toBe("SELECT id FROM users WHERE id > $1 LIMIT $1")
    expect(original(sql.lastIndexOf("$1"))).toBe(text.lastIndexOf(":n"))
  })

  it("drops the ! and ? marks everywhere the marked name is written", () => {
    expect(
      render('SELECT a AS "n!", b AS "m?", c AS "k" FROM t ORDER BY "n!", "m?", "other!"').sql,
    ).toBe('SELECT a AS "n", b AS "m", c AS "k" FROM t ORDER BY "n", "m", "other!"')
  })

  it("knows where in the file each place came from", () => {
    const text = 'SELECT :abcdef, x AS "n!", nmae FROM t'
    const { sql, original } = render(text)
    expect(original(sql.indexOf("nmae"))).toBe(text.indexOf("nmae"))
    expect(original(sql.indexOf("$1"))).toBe(text.indexOf(":abcdef"))
    expect(original(sql.indexOf(","))).toBe(text.indexOf(","))
    expect(original(0)).toBe(0)
  })
})

describe("one statement", () => {
  it.each(["SELECT 1", "VALUES (1)", "with a as (select 1) select * from a", "((SELECT 1))"])(
    "takes %s",
    (text) => {
      expect(() => parse(text)).not.toThrow()
    },
  )

  it.each(["CREATE", "BEGIN", "CALL", "EXEC", "EXECUTE", "PREPARE", "DO", "TRUNCATE", "TABLE"])(
    "refuses %s",
    (verb) => {
      expect(problemIn(`-- why\n${verb.toLowerCase()} x`)).toEqual({
        message: `a SQL file holds one SELECT, VALUES, WITH, INSERT, UPDATE, DELETE or MERGE statement, not ${verb}`,
        at: verb.toLowerCase(),
      })
    },
  )

  it("refuses a second one where it starts", () => {
    expect(problemIn("SELECT ';'; -- one\nDROP TABLE users")).toEqual({
      message: "a SQL file holds one statement; a second one starts here",
      at: "DROP",
    })
  })

  it("refuses a file without one", () => {
    expect(problemIn("-- nothing").message).toBe("the file has no statement")
    expect(problemIn("").message).toBe("the file has no statement")
  })

  it("refuses a placeholder written by hand", () => {
    expect(problemIn("SELECT $1")).toEqual({
      message: "write a parameter as :name, not $1",
      at: "$1",
    })
  })

  it.each([
    ["string", "SELECT 'open"],
    ["quoted identifier", 'SELECT "open'],
    ["comment", "SELECT 1 /* /* */"],
    ["dollar-quoted string", "SELECT $x$ open $$"],
  ])("refuses an unterminated %s", (what, text) => {
    expect(problemIn(text).message).toBe(`unterminated ${what}`)
  })
})

describe("the header", () => {
  it("declares parameters, columns and the reason for having no filter", () => {
    const file = parse(`-- Names by id.
-- @param ids users.id
-- @param tags string[] null
-- @column "Full name" string null
-- @unscoped  a nightly report 
SELECT name AS "Full name" FROM users WHERE id = :ids AND tag = ANY(:tags)`)
    expect(
      [...file.declaredParams.values()].map(({ name, type, nullable }) => [name, type, nullable]),
    ).toEqual([
      ["ids", { path: "users.id" }, false],
      ["tags", { type: "string", array: true }, true],
    ])
    expect(file.declaredColumns.get("Full name")).toMatchObject({
      type: { type: "string", array: false },
      nullable: true,
    })
    expect(file.unscoped).toBe("a nightly report")
  })

  it("is only the leading comments", () => {
    const file = parse("SELECT 1 AS one\n-- @unscoped too late\n-- @anything\n")
    expect(file.unscoped).toBeUndefined()
  })

  it.each([
    [
      "-- @parm a number\nSELECT :a",
      "unknown header line @parm: the lines are @param, @column and @unscoped",
    ],
    ["-- @param a\nSELECT :a", "write -- @param name type, with null after it when it can be null"],
    [
      "-- @param a number maybe\nSELECT :a",
      "write -- @param name type, with null after it when it can be null",
    ],
    ["-- @param b number\nSELECT :a", "@param b: the statement has no :b"],
    ["-- @param a number\n-- @param a string\nSELECT :a", "@param a is written twice"],
    [
      "-- @param a int\nSELECT :a",
      "unknown type int: write a table.column or one of boolean, number, bigint, numeric, string, date, timestamp, bytes, json, uuid, each with an optional []",
    ],
    ["-- @unscoped\nSELECT 1", "@unscoped needs a reason after it"],
    ["-- @unscoped   \nSELECT 1", "@unscoped needs a reason after it"],
  ])("refuses %j", (text, message) => {
    expect(problemIn(text).message).toBe(message)
  })

  it("refuses a name marked both ways", () => {
    expect(problemIn('SELECT 1 AS "a!" UNION SELECT 2 AS "a?"').message).toBe(
      "a is marked with both ! and ?",
    )
  })
})
