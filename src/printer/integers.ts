import type { Dialect } from "../dialect/types.ts"
import { bigintCodec, bigintNumberCodec, encodeParam } from "../schema/codec.ts"
import type { Codec } from "../schema/codec.ts"
import type { SQLDialect } from "../types.ts"

function integerIn(encoded: unknown, codec: Codec | undefined): bigint | undefined {
  if (typeof encoded === "bigint") return encoded
  if (typeof encoded !== "string") return undefined
  return codec === bigintCodec || codec === bigintNumberCodec ? BigInt(encoded) : undefined
}

/**
 * The dialect for a driver whose integers are `"safe"`: it binds an integer as a `bigint` instead
 * of its decimal text, so the driver can tell one it has to refuse from a string. @internal
 */
export function withBigintParams(dialect: Dialect<SQLDialect>): Dialect<SQLDialect> {
  return Object.freeze({
    ...dialect,
    createPrinter() {
      const printer = dialect.createPrinter()
      const coerce = printer.coerceParam.bind(printer)
      printer.coerceParam = (value, position = 1, codec, column) =>
        integerIn(encodeParam(value, codec, dialect.name, position, column), codec) ??
        coerce(value, position, codec, column)
      return printer
    },
  })
}
