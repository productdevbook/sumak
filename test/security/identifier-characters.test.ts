import { describe, expect, it } from "vitest"

import { compileDDL, ddl } from "../../src/ddl.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsafeInputError } from "../../src/errors.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({ tables: { users: { id: integer(), name: text() } } })
const dbs = {
  pg: sumak({ dialect: pgDialect(), schema }),
  mysql: sumak({ dialect: mysqlDialect(), schema }),
  mariadb: sumak({ dialect: mysqlDialect({ flavor: "mariadb" }), schema }),
  sqlite: sumak({ dialect: sqliteDialect(), schema }),
  mssql: sumak({ dialect: mssqlDialect(), schema }),
}
type Db = (typeof dbs)["pg"]
const engines = Object.entries(dbs) as unknown as [keyof typeof dbs, Db][]

const aliased = (db: Db, alias: string) =>
  db
    .selectFrom("users")
    .select(({ users }) => ({ [alias]: users.id }))
    .toSQL().sql
const created = (db: Db, name: string) =>
  compileDDL(db, ddl(db).createTable(name).addColumn("id", "integer").build()).sql

describe("a name from outside the schema", () => {
  it.each(engines)("%s: a NUL throws in a query and in DDL", (_name, db) => {
    expect(() => aliased(db, "a\0b")).toThrow(UnsafeInputError)
    expect(() => created(db, "a\0b")).toThrow(UnsafeInputError)
  })

  it.each(engines)("%s: a character above U+FFFF throws on MySQL and MariaDB only", (name, db) => {
    const refused = name === "mysql" || name === "mariadb"
    for (const run of [() => aliased(db, "a\u{1F600}"), () => created(db, "a\u{1F600}")]) {
      if (refused) expect(run).toThrow(UnsafeInputError)
      else expect(run()).toContain("a\u{1F600}")
    }
  })
})
