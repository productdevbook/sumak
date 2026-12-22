import type { ParamType } from "../types.ts"

const SIZED = /^(varchar|char)\((\d+)\)$/
const EXACT = /^(?:numeric|decimal)\((\d+)(?:\s*,\s*(\d+))?\)$/

const BINARY = /^(?:bytea|(?:var)?binary(?:\(.+\))?)$/

const MAX_NATIONAL = 4000
const MAX_EXACT_DIGITS = 15

/**
 * The parameter type of a column, from the type name the column factories give it.
 *
 * A `numeric` wider than 15 digits has none: the client turns a decimal parameter into a float,
 * and a string the server converts itself keeps every digit.
 *
 * @internal
 */
export function paramTypeOf(dataType: string): ParamType | undefined {
  const type = dataType.trim().toLowerCase()
  const sized = SIZED.exec(type)
  if (sized) {
    const length = Number(sized[2])
    if (length < 1 || length > MAX_NATIONAL) return undefined
    return { kind: sized[1] as "varchar" | "char", length }
  }
  const exact = EXACT.exec(type)
  if (exact) {
    const precision = Number(exact[1])
    if (precision < 1 || precision > MAX_EXACT_DIGITS) return undefined
    return { kind: "decimal", precision, scale: exact[2] === undefined ? 0 : Number(exact[2]) }
  }
  if (BINARY.test(type)) return { kind: "varbinary" }
  switch (type) {
    case "timestamp":
      return { kind: "datetime2" }
    case "bigint":
    case "bigserial":
      return { kind: "bigint" }
  }
  return undefined
}
