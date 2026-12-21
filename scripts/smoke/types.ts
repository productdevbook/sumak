import { boolean, defineSchema, serial, sumak, text } from "sumak"
import type { InferSelectModel } from "sumak"
import * as cli from "sumak/cli"
import * as ddl from "sumak/ddl"
import * as betterSqlite3 from "sumak/drivers/better-sqlite3"
import * as mssqlDriver from "sumak/drivers/mssql"
import * as mysql2 from "sumak/drivers/mysql2"
import * as pgDriver from "sumak/drivers/pg"
import * as introspect from "sumak/introspect"
import * as migrate from "sumak/migrate"
import { mssqlDialect } from "sumak/mssql"
import { mysqlDialect } from "sumak/mysql"
import * as otel from "sumak/otel"
import { count, pgDialect } from "sumak/pg"
import { sqliteDialect } from "sumak/sqlite"
import * as validate from "sumak/validate"

export const entries = [
  cli,
  ddl,
  betterSqlite3,
  mssqlDriver,
  mysql2,
  pgDriver,
  introspect,
  migrate,
  otel,
  validate,
]

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      email: text(),
      active: boolean().notNull().defaultTo(true),
    },
  },
})

type User = InferSelectModel<typeof schema.tables.users>
export const user: User = { id: 1, name: "Ada", email: null, active: true }

const db = sumak({ dialect: pgDialect(), schema })
export const others = [
  sumak({ dialect: mysqlDialect(), schema }),
  sumak({ dialect: sqliteDialect(), schema }),
  sumak({ dialect: mssqlDialect(), schema }),
]

export const listed: Promise<{ id: number; email: string | null }[]> = db
  .selectFrom("users")
  .select("id", "email")
  .where(({ users }) => users.active.eq(true))
  .many()

export const counted = db.selectFrom("users").select({ total: count() }).toSQL()

export const inserted: Promise<{ id: number }> = db
  .insertInto("users")
  .values({ name: "Ada" })
  .returning("id")
  .one()

// @ts-expect-error a column the table does not have
db.selectFrom("users").select("missing")
