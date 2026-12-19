import Database from "better-sqlite3"

import { betterSqlite3Driver } from "../../../src/drivers/better-sqlite3.ts"

betterSqlite3Driver(new Database(":memory:"))
