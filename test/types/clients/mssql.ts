import sql from "mssql"

import { mssqlDriver } from "../../../src/drivers/mssql.ts"

mssqlDriver(await sql.connect("Server=localhost"))
