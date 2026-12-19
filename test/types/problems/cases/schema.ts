import { mysqlDialect } from "../../../../src/dialect/mysql.ts"
import { pgDialect } from "../../../../src/dialect/pg.ts"
import { integer, serial, text } from "../../../../src/schema/column.ts"
import { defineSchema } from "../../../../src/schema/define-schema.ts"
import { sumak } from "../../../../src/sumak.ts"

export const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull(), age: integer() },
    posts: { id: serial().primaryKey(), userId: integer().notNull(), title: text().notNull() },
  },
})

export const pg = sumak({ dialect: pgDialect(), schema })
export const mysql = sumak({ dialect: mysqlDialect(), schema })
