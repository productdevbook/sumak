import { defineSchema, integer, json, jsonb, serial, sumak, text } from "../../src/index.ts"
import { mssqlDialect } from "../../src/mssql.ts"
import { mysqlDialect } from "../../src/mysql.ts"
import { pgDialect } from "../../src/pg.ts"
import { sqliteDialect } from "../../src/sqlite.ts"

export const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      tags: jsonb<string[]>().notNull(),
      scores: json<(number | null)[]>(),
      data: jsonb(),
      list: text(),
    },
    orders: { id: serial().primaryKey(), userId: integer(), total: integer().notNull() },
  },
})

export const pg = sumak({ dialect: pgDialect(), schema })
export const mysql = sumak({ dialect: mysqlDialect(), schema })
export const mariadb = sumak({
  dialect: mysqlDialect({ flavor: "mariadb", version: "10.11" }),
  schema,
})
export const sqlite = sumak({ dialect: sqliteDialect(), schema })
export const mssql = sumak({ dialect: mssqlDialect({ version: 2022 }), schema })

export type Row<Q> = Q extends { readonly __row: infer R } ? R : never
