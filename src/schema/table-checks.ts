import { InvalidSchemaError } from "../errors.ts"
import { isStrictType } from "../printer/ddl-types.ts"
import { ColumnBuilder } from "./column.ts"
import type { NormalizedTable } from "./table.ts"

/** A `namedEnum` column also carries its values, which every database but PostgreSQL prints as a list. */
export function withEnumValues(
  table: NormalizedTable,
  enums: Readonly<Record<string, readonly string[]>>,
): NormalizedTable {
  let columns: NormalizedTable["columns"] | undefined
  for (const [name, builder] of Object.entries(table.columns)) {
    const enumName = builder._def.enumName
    if (enumName === undefined || !Object.hasOwn(enums, enumName)) continue
    columns ??= { ...table.columns }
    columns[name] = new ColumnBuilder(builder._def.dataType, {
      ...builder._def,
      oneOf: enums[enumName]!,
    })
  }
  return columns === undefined ? table : { ...table, columns }
}

export function checkSqliteOptions(name: string, table: NormalizedTable): void {
  if (table.withoutRowid) {
    const keyed =
      table.constraints?.primaryKey !== undefined ||
      Object.values(table.columns).some((c) => c._def.isPrimaryKey)
    if (!keyed) {
      throw new InvalidSchemaError(
        `defineSchema: table "${name}" is WITHOUT ROWID, which needs a primary key`,
      )
    }
    for (const [column, builder] of Object.entries(table.columns)) {
      if (/^(?:big)?serial$/.test(builder._def.dataType)) {
        throw new InvalidSchemaError(
          `defineSchema: column "${name}.${column}" is a serial in a WITHOUT ROWID table, where an integer key does not count up by itself`,
        )
      }
    }
  }
  if (!table.strict) return
  for (const [column, builder] of Object.entries(table.columns)) {
    const own = builder._def.dialectTypes?.sqlite
    if (own !== undefined && !isStrictType(own)) {
      throw new InvalidSchemaError(
        `defineSchema: column "${name}.${column}" has the SQLite type "${own}", which a STRICT table does not allow; it allows INT, INTEGER, REAL, TEXT, BLOB and ANY`,
      )
    }
  }
}
