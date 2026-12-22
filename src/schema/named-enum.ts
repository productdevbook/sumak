import { InvalidSchemaError } from "../errors.ts"
import { quote } from "../utils/quote.ts"
import { ColumnBuilder } from "./column.ts"
import type { NullableColumn } from "./column.ts"

export interface NamedEnum<
  N extends string = string,
  V extends readonly [string, ...string[]] = readonly [string, ...string[]],
> {
  readonly name: N
  readonly values: V
  column(): NullableColumn<V[number]>
}

const SAFE_PART_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const PLAIN_PART_RE = /^[a-z_][a-z0-9_]*$/

function columnDataType(name: string): string {
  const parts = name.split(".")
  const quote = parts.length > 1 || parts.some((p) => !PLAIN_PART_RE.test(p))
  return parts.map((p) => (quote ? `"${p}"` : p)).join(".")
}

export function namedEnum<const N extends string, const V extends readonly [string, ...string[]]>(
  name: N,
  values: V,
): NamedEnum<N, V> {
  const parts = name.split(".")
  if (parts.length > 2 || !parts.every((p) => SAFE_PART_RE.test(p))) {
    throw new InvalidSchemaError(
      `namedEnum: invalid name ${quote(name)} — use an identifier or schema.identifier (letters, digits, underscore)`,
    )
  }
  if (new Set(values).size !== values.length) {
    throw new InvalidSchemaError(`namedEnum: enum "${name}" has duplicate values`)
  }
  const frozen = Object.freeze([...values]) as unknown as V
  const dataType = columnDataType(name)
  return Object.freeze({
    name,
    values: frozen,
    column: () =>
      new ColumnBuilder(dataType, { enumName: name }) as unknown as NullableColumn<V[number]>,
  })
}
