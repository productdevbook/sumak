import { param as rawParam } from "../ast/expression.ts"
import type { ExpressionNode, RawNode } from "../ast/nodes.ts"
import { InvalidArgumentError } from "../errors.ts"
import { notifyUnsafeUsage } from "../security.ts"
import { Bound } from "../utils/bind.ts"
import { identSentinel, literalSentinel, paramSentinel } from "../utils/raw-sentinel.ts"
import { Expression, isExpressionValue } from "./expression.ts"
import type { ExpressionLike } from "./expression.ts"

type Interpolated = ExpressionLike<unknown> | string | number | boolean | Date | null

// oxlint-disable-next-line no-control-regex -- intentional sentinel
const PARAM_SENTINEL = /\u0000SUMAK_PARAM_(\d+)\u0000/g

function embed(node: ExpressionNode, params: unknown[]): string {
  switch (node.type) {
    case "literal":
      return literalSentinel(node.value)
    case "param":
      params.push(node.value)
      return paramSentinel(params.length - 1)
    case "column_ref":
      return identSentinel(node.table ? [node.table, node.column] : [node.column])
    case "raw": {
      const offset = params.length
      params.push(...node.params)
      return node.sql.replaceAll(
        PARAM_SENTINEL,
        (_, n) => `\u0000SUMAK_PARAM_${Number(n) + offset}\u0000`,
      )
    }
    default:
      throw new InvalidArgumentError(
        "sql`` template cannot inline a " +
          `${node.type} expression. Extract it to a named column ` +
          "via `.select({ alias: expr })` and reference the alias, or " +
          "use the builder API directly.",
      )
  }
}

/**
 * Raw SQL with every interpolated value bound as a parameter; an interpolated expression is
 * embedded where it stands. Column references, `sql.ref`, `sql.table` and literals stay
 * placeholders that the printer fills in, so they are quoted and spelled for the target dialect.
 */
export function sql<T = unknown>(
  strings: TemplateStringsArray,
  ...values: Interpolated[]
): Expression<T> {
  const params: unknown[] = []
  let text = ""
  for (let i = 0; i < strings.length; i++) {
    text += strings[i]!
    if (i >= values.length) continue
    const value = values[i]
    if (isExpressionValue(value)) {
      text += embed(value.node, params)
    } else {
      params.push(value)
      text += paramSentinel(params.length - 1)
    }
  }
  const node: RawNode = { type: "raw", sql: text, params }
  return new Expression<T>(node)
}

export namespace sql {
  export function ref(name: string, table?: string): Expression<unknown> {
    return new Expression({ type: "column_ref", column: name, table })
  }

  export function table(name: string, schema?: string): Expression<unknown> {
    return new Expression({
      type: "raw",
      sql: identSentinel(schema ? [schema, name] : [name]),
      params: [],
    })
  }

  /** A JSON value, bound as one parameter holding its JSON text. */
  export function json<T = unknown>(value: T): Expression<T> {
    return new Expression<T>(Object.freeze(rawParam(0, new Bound("json", value))))
  }

  /** A PostgreSQL array value, bound as one parameter. */
  export function array<T>(values: readonly T[]): Expression<T[]> {
    return new Expression<T[]>(Object.freeze(rawParam(0, new Bound("array", values))))
  }

  /** Raw SQL text with no escaping: never pass user input. */
  export function unsafe<T = unknown>(text: string): Expression<T> {
    notifyUnsafeUsage("sql.unsafe", text)
    return new Expression<T>({ type: "raw", sql: text, params: [] })
  }

  export function lit<T extends string | number | boolean | null>(value: T): Expression<T> {
    return new Expression<T>({ type: "literal", value })
  }
}
