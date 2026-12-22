import type { PGlite } from "@electric-sql/pglite"

import type { AnySchema } from "../../src/schema/define-schema.ts"
import { pgSqlFiles } from "../../src/sql/pg/index.ts"
import { describerFor } from "./describer.ts"
import type { Describer } from "./describer.ts"

export type { Describer } from "./describer.ts"

/** Creates `schema` in `pg` and describes SQL files on it, as the mapper does. */
export function describerOn(pg: PGlite, schema: AnySchema): Promise<Describer> {
  class Shared {
    constructor() {
      return pg
    }
  }
  return describerFor(pgSqlFiles, schema, { load: async () => ({ PGlite: Shared }) })
}
