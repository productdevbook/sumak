import pg from "pg"

import { pgDriver } from "../../../src/drivers/pg.ts"

pgDriver(new pg.Pool())
pgDriver(new pg.Client())
