import type { Expression as LegacyExpression } from "../ast/typed-expression.ts"
import { sql as legacySql } from "../builder/sql.ts"
import { notifyUnsafeUsage } from "../security.ts"
import { Expression, isExpressionValue } from "./expression.ts"
import type { ExpressionLike } from "./expression.ts"

type Interpolated = ExpressionLike<unknown> | string | number | boolean | Date | null

function lift(value: Interpolated): LegacyExpression<never> | string | number | boolean | null {
  if (isExpressionValue(value)) return value as unknown as LegacyExpression<never>
  return value as string | number | boolean | null
}

/**
 * Raw SQL with every interpolated value bound as a parameter; an interpolated expression is
 * embedded where it stands.
 */
export function sql<T = unknown>(
  strings: TemplateStringsArray,
  ...values: Interpolated[]
): Expression<T> {
  return new Expression<T>(legacySql<T>(strings, ...values.map(lift)).node)
}

export namespace sql {
  export function ref(name: string, table?: string): Expression<unknown> {
    return new Expression(legacySql.ref(name, table).node)
  }

  export function table(name: string, schema?: string): Expression<unknown> {
    return new Expression(legacySql.table(name, schema).node)
  }

  /** Raw SQL text with no escaping: never pass user input. */
  export function unsafe<T = unknown>(text: string): Expression<T> {
    notifyUnsafeUsage("unsafeRawExpr", text)
    return new Expression<T>(legacySql.unsafe(text).node)
  }

  export function lit<T extends string | number | boolean | null>(value: T): Expression<T> {
    return new Expression<T>(legacySql.lit(value).node)
  }
}
