import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { integer, serial, text, timestamp, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"

export const namedTables = {
  users: {
    id: serial().primaryKey(),
    userName: varchar(50).notNull(),
    createdAt: timestamp(),
    orgId: integer(),
    nickName: text().name("nick"),
  },
  posts: {
    id: serial().primaryKey(),
    authorId: integer().notNull(),
    createdAt: timestamp(),
    title: text(),
  },
}

export const namedSchema = defineSchema({ casing: "snake_case", tables: namedTables })

const factories = {
  pg: () => pgDialect(),
  mysql: () => mysqlDialect(),
  sqlite: sqliteDialect,
  mssql: mssqlDialect,
} as const

export const namedDb = (dialect: SQLDialect = "pg", plugins: SumakPlugin[] = []) =>
  sumak({ dialect: factories[dialect](), schema: namedSchema, plugins })

export const pgNamed = namedDb("pg")
