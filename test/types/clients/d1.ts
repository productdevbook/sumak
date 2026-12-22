import type { Miniflare } from "miniflare"

import { d1Driver } from "../../../src/drivers/d1.ts"

declare const database: Awaited<ReturnType<Miniflare["getD1Database"]>>

d1Driver(database)
d1Driver(database.withSession())
