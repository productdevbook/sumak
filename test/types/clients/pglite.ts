import { PGlite } from "@electric-sql/pglite"

import { pgliteDriver } from "../../../src/drivers/pglite.ts"

pgliteDriver(new PGlite())
pgliteDriver(new PGlite("memory://"), {
  init: (pg) => pg.exec("SET search_path TO app, public"),
})
