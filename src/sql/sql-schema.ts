import { readFileSync } from "node:fs"

import type { Driver } from "../driver/types.ts"
import { generatedColumns, generateSchemaCode } from "../introspect/generate.ts"
import { introspect } from "../introspect/index.ts"
import type { IntrospectedSchema } from "../introspect/types.ts"
import type { SchemaResponse } from "./load-schema.ts"
import { lineAndColumn } from "./locate.ts"
import { loadPglite, unitOffset } from "./pg/pglite.ts"
import type { Pglite } from "./pg/pglite.ts"

const text = (value: string): string => value
/** timestamp, date and arrays of them come as text, as node-postgres hands them to sumak. */
const AS_TEXT = { 1114: text, 1082: text, 1115: text, 1182: text }

function reader(pg: Pglite): Driver {
  return {
    connection: "single",
    capabilities: {
      dialect: "pg",
      transactions: "interactive",
      savepoints: true,
      isolation: ["READ COMMITTED"],
      stream: false,
      cancel: "none",
      namedStatements: false,
      settings: true,
      copy: false,
    },
    query: async (sql, params) =>
      (await pg.query<Record<string, unknown>>(sql, [...params], { parsers: AS_TEXT })).rows,
    execute: async (sql, params) => {
      await pg.query(sql, [...params])
      return { affected: 0 }
    },
  }
}

const SCHEMA = /^export const schema = /m

/**
 * The module a schema written in SQL stands for: what `sumak introspect` writes for the database
 * the file creates, with `schema` as an export in every case.
 */
export function schemaModule(introspected: IntrospectedSchema): string {
  const code = generateSchemaCode(introspected)
  const own = SCHEMA.test(code)
    ? code
    : `import { defineSchema } from "sumak"\n${code}\nexport const schema = defineSchema({ tables })\n`
  return `${own}\nexport default schema\n`
}

/** The JavaScript of `schemaModule`: its only types are `as const` and the data of a customType. */
export function schemaJavaScript(code: string): string {
  return code
    .replace(/^\} as const$/m, "}")
    .replaceAll(/^(const \w+ = customType)<\{ data: \w+ \}>\(/gm, "$1(")
}

/** Creates the database of a schema.sql in PGlite and reads it back. */
export async function loadSqlSchema(
  file: string,
  load: (name: string) => Promise<unknown>,
): Promise<SchemaResponse> {
  const files = [file]
  let ddl: string
  try {
    ddl = readFileSync(file, "utf8")
  } catch (error) {
    return { ok: false, message: `${file}: ${(error as Error).message}`, files }
  }
  const { pg } = await loadPglite(load)
  try {
    try {
      await pg.exec(ddl)
      // A dump empties the search_path of its session.
      await pg.exec("RESET ALL")
    } catch (error) {
      const { message, position } = error as { message: string; position?: string }
      const place =
        position === undefined
          ? ""
          : `:${lineAndColumn(ddl, { start: unitOffset(ddl, Number(position) - 1) }).join(":")}`
      return { ok: false, message: `${file}${place}: ${message}`, files }
    }
    const introspected = await introspect(reader(pg), "pg", { schemas: ["*"] })
    return {
      ok: true,
      name: "schema",
      info: { tables: generatedColumns(introspected), ddl: [ddl] },
      files,
      code: schemaModule(introspected),
    }
  } finally {
    await pg.close()
  }
}
