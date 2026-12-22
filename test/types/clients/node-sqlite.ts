import { DatabaseSync } from "node:sqlite"

import { nodeSqliteDriver } from "../../../src/drivers/node-sqlite.ts"
import type { NodeSqliteDriverOptions } from "../../../src/drivers/node-sqlite.ts"

nodeSqliteDriver(new DatabaseSync(":memory:"))
nodeSqliteDriver(new DatabaseSync(":memory:"), {
  foreignKeys: false,
  statementCache: 0,
  init: (db) => db.exec("PRAGMA synchronous = NORMAL"),
})

export const options: NodeSqliteDriverOptions<DatabaseSync> = {
  init: (db) => db.enableLoadExtension(false),
}
