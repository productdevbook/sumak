import type { ExpressionNode, InsertNode } from "../ast/nodes.ts"
import { hasParameter } from "../ast/parameterless.ts"
import { isPlaceholder } from "../builder/compiled.ts"
import { unsupportedForm } from "../dialect/features.ts"
import { InvalidQueryError } from "../errors.ts"
import type { ColumnBuilder, ColumnDef } from "../schema/column.ts"
import { Bound } from "../utils/bind.ts"

type Columns = Readonly<Record<string, ColumnBuilder<any, any, any>>>

const TYPES: Readonly<Record<string, string>> = {
  serial: "int4",
  integer: "int4",
  int: "int4",
  bigserial: "int8",
  bigint: "int8",
  smallserial: "int2",
  smallint: "int2",
  // A cast to a type with a length cuts a long value off, and a bare char or bit has the length 1.
  char: "bpchar",
  character: "bpchar",
  "character varying": "varchar",
  bit: "varbit",
  "bit varying": "varbit",
}

/** The element type of the array that carries a column; the column checks length and precision. */
function elementType(dataType: string): string {
  const type = dataType.trim()
  if (type.includes('"')) return type
  const bare = type
    .replace(/\s*\([^)]*\)/, "")
    .replace(/\s+/g, " ")
    .trim()
  return TYPES[bare.toLowerCase()] ?? bare
}

/** The PostgreSQL type a parameter of this column is cast to, without a length or a precision. */
export function castTypeOf(
  def: Pick<ColumnDef, "dataType" | "dialectTypes" | "arrayDims">,
): string | undefined {
  const declared = (def.dialectTypes === undefined ? def.dataType : def.dialectTypes.pg)?.trim()
  if (declared === undefined) return undefined
  const element = declared.replace(/(?:\s*\[\d*\])+$/, "")
  const isArray = def.arrayDims !== undefined || element !== declared
  return isArray ? `${elementType(element)}[]` : elementType(element)
}

const isDefault = (value: ExpressionNode): boolean =>
  value.type === "raw" && value.sql === "DEFAULT"

function fail(node: InsertNode, column: string, why: string): never {
  throw new InvalidQueryError(
    `values(rows, { strategy: "unnest" }): column "${column}" of "${node.table.name}" ${why}`,
  )
}

/**
 * The array type of each column of an unnest insert. A column without one holds the same
 * expression in every row and goes to the select list. Anything else an array cannot carry throws.
 */
export function unnestTypes(
  node: InsertNode,
  columns: Columns | undefined,
): (string | undefined)[] {
  const types = node.columns.map((column, i) => {
    const cells = node.values.map((row) => row[i]!)
    if (cells.some(isDefault)) {
      fail(
        node,
        column,
        "is not set in every row, and unnest has no DEFAULT: set it or leave it out",
      )
    }
    if (cells.every((cell) => cell.type !== "param")) {
      const [first, ...rest] = cells
      if (hasParameter(first!) || rest.some((cell) => cell !== first && hasParameter(cell))) {
        fail(
          node,
          column,
          "holds an expression with a parameter: use values(rows) without a strategy",
        )
      }
      const text = JSON.stringify(first)
      if (rest.some((cell) => cell !== first && JSON.stringify(cell) !== text)) {
        fail(
          node,
          column,
          "holds a different expression per row: use values(rows) without a strategy",
        )
      }
      return undefined
    }
    for (const cell of cells) {
      if (cell.type !== "param") {
        fail(node, column, "mixes values and expressions: use values(rows) without a strategy")
      }
      if (isPlaceholder(cell.value)) {
        fail(node, column, "holds a placeholder(), which cannot be one element of an array")
      }
      if (cell.value instanceof Bound && cell.value.kind === "array") {
        fail(node, column, "holds an array, which unnest would flatten")
      }
    }
    const def =
      columns !== undefined && Object.hasOwn(columns, column) ? columns[column]!._def : undefined
    if (def === undefined) fail(node, column, "is not in the schema, so its type is not known")
    const dataType = def.dialectTypes === undefined ? def.dataType : def.dialectTypes.pg
    if (dataType === undefined) {
      throw unsupportedForm("pg", `customType ${def.dataType}`)
    }
    if (def.arrayDims !== undefined || dataType.trim().endsWith("]")) {
      fail(node, column, "is an array, which unnest would flatten")
    }
    return elementType(dataType)
  })
  if (types.every((type) => type === undefined)) {
    throw new InvalidQueryError(
      `values(rows, { strategy: "unnest" }) needs a column of plain values in "${node.table.name}".`,
    )
  }
  return types
}
