import pg from "pg"

import { pgDriver } from "../../../src/drivers/pg.ts"

pgDriver(new pg.Pool())
pgDriver(new pg.Pool(), { cancel: "local" })
pgDriver(new pg.Client())
pgDriver(new pg.Client(), { cancelClient: () => new pg.Client() })
