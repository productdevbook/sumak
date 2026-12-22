import { describe, expect, it } from "vitest"

import {
  hasImplicitGroup,
  hasOuterJoin,
  isCertain,
  isColumn,
  verbOf,
} from "../../src/sql/certain.ts"
import { mysqlSqlFiles } from "../../src/sql/mysql/index.ts"
import { itemOfColumn, outlineOf } from "../../src/sql/outline.ts"
import { parseSqlFile } from "../../src/sql/parse.ts"

const parse = (text: string) => parseSqlFile(text, mysqlSqlFiles.lex)
const item = (written: string) => {
  const file = parse(`SELECT ${written} FROM t`)
  return [itemOfColumn(outlineOf(file), 0, 1), file] as const
}

describe("a select item that is never null, whatever the rows", () => {
  it.each([
    "count(*)",
    "COUNT(DISTINCT a) AS n",
    "count(*) n",
    "count(*) OVER (PARTITION BY a) AS n",
    "count(*) OVER w",
    "1",
    "'x' AS kind",
    "coalesce(sum(a), 0) AS total",
    "ifnull(a, 'none')",
  ])("%s", (written) => {
    expect(isCertain(...item(written))).toBe(true)
  })

  it.each([
    "a",
    "sum(a)",
    "count(*) + a",
    "count(*) / 0",
    "nullif(count(*), 0)",
    "1 / 0",
    "1 IS NULL OR NULL",
    "coalesce(a, b)",
    "coalesce(a, 0) + b",
    "coalesce(a, 1 / 0)",
    "coalesce(a, (SELECT 1))",
    "(SELECT count(*) FROM u WHERE id = -1 GROUP BY id)",
    "t.count",
    "NULL",
  ])("not %s", (written) => {
    expect(isCertain(...item(written))).toBe(false)
  })

  it("not in a set operation, where the other side may be null", () => {
    const file = parse("SELECT count(*) FROM t UNION SELECT a FROM t")
    expect(isCertain(outlineOf(file).items[0], file)).toBe(false)
  })

  it.each([
    "SELECT coalesce(a, '-') AS k, count(*) FROM t GROUP BY k WITH ROLLUP",
    "SELECT 'x' AS k, count(*) FROM t GROUP BY k WITH ROLLUP",
  ])("not a key of rolled up groups, but the count of one: %s", (statement) => {
    const file = parse(statement)
    const [key, count] = outlineOf(file).items
    expect(isCertain(key, file)).toBe(false)
    expect(isCertain(count, file)).toBe(true)
  })

  it("not by an item of a WITH clause before a statement in brackets", () => {
    const file = parse("WITH a AS (SELECT 1 AS x) (SELECT b FROM t)")
    const { items } = outlineOf(file)
    expect(items.map((one) => one.last.value)).toEqual(["b"])
    expect(isCertain(items[0], file)).toBe(false)
  })

  it("not a column a star may have moved", () => {
    const outline = outlineOf(parse("SELECT 1, t.*, count(*) FROM t"))
    expect(itemOfColumn(outline, 0, 4)).toBe(outline.items[0])
    expect(itemOfColumn(outline, 1, 4)).toBeUndefined()
    expect(itemOfColumn(outline, 3, 4)).toBe(outline.items[2])
  })
})

describe("what the text says of a statement", () => {
  it.each([
    ["a", true],
    ["t.a AS b", true],
    ["`t`.`a` b", true],
    ["a + 1", false],
    ["f(a)", false],
    ["*", false],
  ])("%s is one column: %s", (written, expected) => {
    expect(isColumn(item(written)[0])).toBe(expected)
  })

  it.each([
    ["SELECT a FROM t LEFT JOIN u ON 1", true],
    ["SELECT a FROM t NATURAL RIGHT JOIN u", true],
    ["SELECT LEFT(a, 2) FROM t JOIN u ON 1", false],
  ])("%s has an outer join: %s", (statement, expected) => {
    expect(hasOuterJoin(parse(statement))).toBe(expected)
  })

  it.each([
    ["SELECT a, max(b) FROM t", true],
    ["SELECT a, max(b) FROM t GROUP BY a", false],
    ["SELECT a, max(b) OVER () FROM t", false],
    ["SELECT x.a FROM (SELECT a, max(b) FROM t) x GROUP BY x.a", true],
    ["SELECT a, lower(b) FROM t", false],
  ])("%s may be one group of no rows: %s", (statement, expected) => {
    expect(hasImplicitGroup(parse(statement), (name) => name === "max")).toBe(expected)
  })

  it.each([
    ["WITH a AS (SELECT 1) DELETE FROM t WHERE x IN (SELECT 1 FROM a)", "DELETE"],
    ["(SELECT 1) UNION (SELECT 2)", "SELECT"],
    ["WITH a (b) AS (SELECT 1), c AS (DELETE FROM t) (SELECT 2)", "SELECT"],
    ["WITH a AS (SELECT 1) REPLACE INTO t SELECT 1 FROM a", "REPLACE"],
  ])("the verb of %s is %s", (statement, verb) => {
    expect(verbOf(parse(statement))).toBe(verb)
  })
})
