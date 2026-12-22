import { boolean, defineSchema, serial, sumak, text } from "sumak"
import type { InferSelectModel } from "sumak"
import * as cli from "sumak/cli"
import * as ddl from "sumak/ddl"
import * as awsDataApi from "sumak/drivers/aws-data-api"
import * as betterSqlite3 from "sumak/drivers/better-sqlite3"
import * as bunSql from "sumak/drivers/bun-sql"
import * as bunSqlite from "sumak/drivers/bun-sqlite"
import * as d1 from "sumak/drivers/d1"
import * as libsql from "sumak/drivers/libsql"
import * as mssqlDriver from "sumak/drivers/mssql"
import * as mysql2 from "sumak/drivers/mysql2"
import * as neonHttp from "sumak/drivers/neon-http"
import * as nodeSqlite from "sumak/drivers/node-sqlite"
import * as pgDriver from "sumak/drivers/pg"
import * as pglite from "sumak/drivers/pglite"
import * as postgresJs from "sumak/drivers/postgres-js"
import * as introspect from "sumak/introspect"
import * as migrate from "sumak/migrate"
import { mssqlDialect } from "sumak/mssql"
import { mysqlDialect } from "sumak/mysql"
import * as otel from "sumak/otel"
import { count, pgDialect } from "sumak/pg"
import * as sqlFiles from "sumak/sql"
import { sqliteDialect } from "sumak/sqlite"
import * as testing from "sumak/testing"
import * as validate from "sumak/validate"

export const entries = [
  cli,
  ddl,
  awsDataApi,
  betterSqlite3,
  d1,
  libsql,
  mssqlDriver,
  mysql2,
  bunSql,
  bunSqlite,
  neonHttp,
  nodeSqlite,
  pgDriver,
  pglite,
  postgresJs,
  introspect,
  migrate,
  otel,
  sqlFiles,
  testing,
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
