import { insertIdOf, isInsertStatement } from "../driver/insert-id.ts"
import type { ExecuteResult, Row } from "../driver/types.ts"
import { InvalidParameterError } from "../errors.ts"

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)

/** Whether a number holds `value` exactly. */
export const isSafe = (value: bigint): boolean => value >= -MAX_SAFE && value <= MAX_SAFE

/** Bytes of length 0 that still have an address: a client binds NULL for a view without one. */
const NO_BYTES = new Uint8Array(1).subarray(0, 0)

/** What the clients would store as something else: no bytes, and a bigint past 64 bits. */
export function bindable(params: readonly unknown[]): unknown[] {
  return params.map((value, i) => {
    if (value instanceof Uint8Array && value.length === 0) return NO_BYTES
    if (typeof value === "bigint" && BigInt.asIntN(64, value) !== value) {
      throw new InvalidParameterError({
        position: i + 1,
        message: `parameter ${i + 1} is a bigint that does not fit in the 64 bits of an SQLite integer`,
      })
    }
    return value
  })
}

/** Read exactly, every integer is a bigint; one that a number holds becomes a number. */
export function smallAsNumber(row: Row): Row {
  for (const key of Object.keys(row)) {
    const value = row[key]
    if (typeof value === "bigint" && isSafe(value)) row[key] = Number(value)
  }
  return row
}

/** The statements that set SQLite's change count; after any other it still holds the last one's. */
export const WRITES =
  /^(?:\s|--[^\n]*\n|\/\*(?:[^*]|\*(?!\/))*\*\/)*(?:insert|update|delete|replace|with)\b/i

/** What a client that reports `changes` and the last rowid with each statement says about `sql`. */
export function written(
  sql: string,
  changes: number,
  rowid: number | bigint | undefined,
): ExecuteResult {
  const affected = WRITES.test(sql) ? changes : 0
  const insertId = affected > 0 && isInsertStatement(sql) ? insertIdOf(rowid) : undefined
  return insertId === undefined ? { affected } : { affected, insertId }
}
