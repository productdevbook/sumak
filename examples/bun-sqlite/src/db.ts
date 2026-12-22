import { Database } from "bun:sqlite"

import { sumak } from "sumak"
import { bunSqliteDriver } from "sumak/drivers/bun-sqlite"
import { sqliteDialect } from "sumak/sqlite"

import { schema } from "./schema.ts"

export const db = sumak({
  dialect: sqliteDialect(),
  driver: bunSqliteDriver(new Database("app.db"), {
    init: (file) => file.exec("PRAGMA journal_mode = WAL"),
  }),
  schema,
})
