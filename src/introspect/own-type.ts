import { columnConstraintName } from "../utils/constraint-name.ts"
import type { ColumnConstraintKind } from "../utils/constraint-name.ts"
import { validateDataType } from "../utils/security.ts"

export interface ReadType {
  readonly dataType: string
  readonly typeArgs?: readonly (number | string)[]
  readonly customType?: string
}

/**
 * A column whose exact database type no factory prints: `type` is written as a `customType`, or,
 * when DDL could not print it, as a type the generator leaves a TODO for.
 */
export function ownType(dataType: string, type: string): ReadType {
  try {
    validateDataType(type)
  } catch {
    return { dataType: type }
  }
  return { dataType, customType: type }
}

/** Whether the name is the one a constraint declared on its column gets, so the name can be left out. */
export function isDefaultName(
  name: string,
  table: string,
  column: string,
  kind: ColumnConstraintKind,
): boolean {
  return name === columnConstraintName(table, column, kind)
}
