import sql from "mssql"

import { mssqlDriver } from "../../../src/drivers/mssql.ts"

const pool = await sql.connect("Server=localhost")
mssqlDriver(pool)
mssqlDriver(pool, { types: sql })
mssqlDriver(pool, { init: (connection) => connection.request().query("SELECT 1") })
