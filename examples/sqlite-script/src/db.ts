import { DatabaseSync } from "node:sqlite"

import { sumak } from "sumak"
import { nodeSqliteDriver } from "sumak/drivers/node-sqlite"
import { sqliteDialect } from "sumak/sqlite"

import { schema } from "./schema.ts"

export const db = sumak({
  dialect: sqliteDialect(),
  driver: nodeSqliteDriver(new DatabaseSync("app.db")),
  schema,
})
