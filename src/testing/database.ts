import { compileDDL, ddl, generateDDL } from "../builder/ddl/db.ts"
import type { Dialect } from "../dialect/types.ts"
import type { Driver } from "../driver/types.ts"
import {
  bigint,
  boolean,
  bytea,
  doublePrecision,
  integer,
  json,
  serial,
  timestamp,
  varchar,
} from "../schema/column.ts"
import { defineSchema } from "../schema/define-schema.ts"
import { sumak } from "../sumak.ts"

const schema = defineSchema({
  tables: {
    sumak_conf_rows: { id: integer().primaryKey(), name: varchar(50).notNull() },
    sumak_conf_serials: { id: serial().primaryKey(), name: varchar(50).notNull() },
    sumak_conf_values: {
      id: integer().primaryKey(),
      note: varchar(100),
      flag: boolean(),
      small: integer(),
      real: doublePrecision(),
      big: bigint(),
      at: timestamp(),
      raw: bytea(),
      doc: json<unknown>(),
    },
    sumak_conf_parents: {
      id: integer().primaryKey(),
      email: varchar(50).notNull().unique(),
      score: integer().check("score > 0"),
    },
    sumak_conf_children: {
      id: integer().primaryKey(),
      parent_id: integer().references("sumak_conf_parents", "id"),
    },
  },
})

export function openDatabase(dialect: Dialect, driver: Driver) {
  return sumak({ dialect, driver, schema })
}

export type ContractDb = ReturnType<typeof openDatabase>

export async function dropTables(db: ContractDb): Promise<void> {
  for (const name of Object.keys(schema.tables).reverse()) {
    await db.executeCompiledNoRows(compileDDL(db, ddl(db).dropTable(name).ifExists().build()))
  }
}

export async function createTables(db: ContractDb): Promise<void> {
  for (const statement of generateDDL(db)) await db.executeCompiledNoRows(statement)
}
