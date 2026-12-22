import { describe, expect, it } from "vitest"

import { mysqlSqlFiles } from "../../src/sql/mysql/index.ts"
import { returnedAsSelect } from "../../src/sql/mysql/returning.ts"
import { outlineOf } from "../../src/sql/outline.ts"
import { parseSqlFile } from "../../src/sql/parse.ts"

const asSelect = (text: string) => {
  const file = parseSqlFile(text, mysqlSqlFiles.lex)
  return returnedAsSelect(file, outlineOf(file))
}

describe("what a write returns, as a query MariaDB can prepare", () => {
  it.each([
    ["INSERT INTO t (a) VALUES (1) RETURNING id, a", "SELECT id, a\nFROM t"],
    ["INSERT IGNORE t VALUES (1) RETURNING *", "SELECT *\nFROM t"],
    ["INSERT INTO `t` SELECT a FROM u RETURNING id", "SELECT id\nFROM `t`"],
    ["INSERT INTO d.t SET a = :a RETURNING a + :b AS n", "SELECT a + ? AS n\nFROM d.t"],
    ['DELETE FROM t RETURNING a AS "n!", f(a, 1)', 'SELECT a AS "n", f(a, 1)\nFROM t'],
    [
      "DELETE QUICK FROM t PARTITION (p) WHERE a IN (SELECT a FROM u) RETURNING id",
      "SELECT id\nFROM t PARTITION (p)",
    ],
  ])("%s", (statement, query) => {
    expect(asSelect(statement)).toBe(query)
  })

  it.each(["INSERT INTO t (a) VALUES (1)", "DELETE FROM t", "SELECT a FROM t"])(
    "is nothing for %s",
    (statement) => {
      expect(asSelect(statement)).toBeUndefined()
    },
  )
})
