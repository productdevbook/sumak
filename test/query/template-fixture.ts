import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import {
  bigint,
  boolean,
  bytea,
  char,
  customType,
  integer,
  jsonb,
  numeric,
  serial,
  text,
  timestamp,
  timestamptz,
  varchar,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { sumak } from "../../src/sumak.ts"

export const mood = namedEnum("mood", ["ok", "bad"])
export const citext = customType<{ data: string }>({
  dataType: { pg: "citext", mysql: "varchar(255)", sqlite: "text", mssql: "nvarchar(255)" },
})

export const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      age: integer(),
      active: boolean(),
      at: timestamp(),
      atz: timestamptz(),
      blob: bytea(),
      big: bigint(),
      email: citext(),
      mood: mood.column(),
      code: varchar(3),
      price: numeric(10, 2),
      c: char(2),
      tags: text().array(),
      data: jsonb(),
      tenantId: integer(),
    },
    posts: {
      id: serial().primaryKey(),
      userId: integer().notNull(),
      title: text().notNull(),
      tenantId: integer(),
    },
  },
  enums: [mood],
})

export const pg = sumak({ dialect: pgDialect(), schema })
export const mysql = sumak({ dialect: mysqlDialect(), schema })
export const mariadb = sumak({ dialect: mysqlDialect({ flavor: "mariadb" }), schema })
export const sqlite = sumak({ dialect: sqliteDialect(), schema })
export const mssql = sumak({ dialect: mssqlDialect(), schema })
export const all = { pg, mysql, mariadb, sqlite, mssql }
