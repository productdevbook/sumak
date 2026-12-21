import { createConnection, createPool } from "mysql2/promise"

import { mysql2Driver } from "../../../src/drivers/mysql2.ts"

mysql2Driver(createPool("mysql://localhost"))
mysql2Driver(createPool("mysql://localhost"), {
  cancelConnection: () => createConnection("mysql://localhost"),
})
mysql2Driver(await createConnection("mysql://localhost"))
mysql2Driver(createPool("mysql://localhost"), { init: (conn) => conn.query("SELECT 1") })
