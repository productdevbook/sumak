import type { ExpressionNode, RawNode } from "../ast/nodes.ts"
import { brandExpression, isExpression } from "../ast/typed-expression.ts"
import type { Expression } from "../ast/typed-expression.ts"
import { identSentinel, literalSentinel, paramSentinel } from "../utils/raw-sentinel.ts"

/**
 * Tagged template literal for raw SQL with auto-parameterization.
 *
 * Interpolated values are handled based on their type:
 * - `Expression<T>` → embedded as AST node (printed inline)
 * - Everything else → parameterized, including an object that only looks like an expression
 *
 * ```ts
 * sql`SELECT * FROM users WHERE id = ${val(1)}`
 * sql`SELECT * FROM users WHERE name = ${"Alice"}`
 * ```
 *
 * Column references, `sql.ref` / `sql.table` and literal values are left as
 * placeholders that the printer fills in for the target dialect, so they
 * come out quoted (`"x"`, `\`x\``, `[x]`) and spelled (`TRUE` / `1`) the way
 * that database expects. The literal text of the template is passed through
 * as written.
 */
export function sql<T = unknown>(
  strings: TemplateStringsArray,
  ...values: (Expression<any> | string | number | boolean | null)[]
): Expression<T> {
  const sqlParts: string[] = []
  const params: unknown[] = []

  for (let i = 0; i < strings.length; i++) {
    sqlParts.push(strings[i]!)

    if (i < values.length) {
      const value = values[i]
      if (isExpression(value)) {
        // Expression<T> — inline the node's SQL representation
        // We use a placeholder that the printer will replace
        const exprNode = value.node
        if (exprNode.type === "literal") {
          sqlParts.push(literalSentinel(exprNode.value))
        } else if (exprNode.type === "param") {
          params.push(exprNode.value)
          sqlParts.push(paramSentinel(params.length - 1))
        } else if (exprNode.type === "column_ref") {
          sqlParts.push(
            identSentinel(exprNode.table ? [exprNode.table, exprNode.column] : [exprNode.column]),
          )
        } else if (exprNode.type === "raw") {
          // Nested sql`` template: the inner RawNode has its own
          // sentinels `\x00SUMAK_PARAM_N\x00` whose N indices are local
          // (0..inner.params.length-1). If we splice them verbatim they
          // collide with the outer's sentinels — every inner `_0` now
          // points at outer param 0, and the appended inner params are
          // unreferenced. Renumber by the current param offset.
          const offset = params.length
          // oxlint-disable-next-line no-control-regex -- intentional sentinel
          const sentinelRe = /\u0000SUMAK_PARAM_(\d+)\u0000/g
          const remapped = exprNode.sql.replaceAll(
            sentinelRe,
            (_, n) => `\u0000SUMAK_PARAM_${Number(n) + offset}\u0000`,
          )
          params.push(...exprNode.params)
          sqlParts.push(remapped)
        } else {
          // The sql`` template only knows how to inline the primitive
          // expression node types above. Anything else (window_function,
          // subquery, case, etc.) needs the full printer pipeline, which
          // the template doesn't have access to. Refuse instead of
          // silently emitting `(?)` (which is not valid scalar SQL).
          throw new TypeError(
            "sql`` template cannot inline a " +
              `${exprNode.type} expression. Extract it to a named column ` +
              "via `.select({ alias: expr })` and reference the alias, or " +
              "use the builder API directly.",
          )
        }
      } else {
        // Primitive value → parameterize
        params.push(value)
        sqlParts.push(paramSentinel(params.length - 1))
      }
    }
  }

  const rawSql = sqlParts.join("")
  const node: RawNode = {
    type: "raw",
    sql: rawSql,
    params,
  }
  return brandExpression<T>(node)
}

export namespace sql {
  /**
   * SQL identifier quoting helper for use in sql`` template.
   *
   * ```ts
   * sql`SELECT * FROM ${sql.ref("users")} WHERE ${sql.ref("id")} = ${1}`
   * ```
   */
  export function ref(name: string, table?: string): Expression<any> {
    const node: ExpressionNode = { type: "column_ref", column: name, table }
    return brandExpression<any>(node)
  }

  /**
   * SQL table reference for use in sql`` template. The printer quotes it
   * for the target dialect and escapes the delimiter characters.
   */
  export function table(name: string, schema?: string): Expression<any> {
    const node: RawNode = {
      type: "raw",
      sql: identSentinel(schema ? [schema, name] : [name]),
      params: [],
    }
    return brandExpression<any>(node)
  }

  /**
   * Unsafe raw SQL string — no escaping.
   *
   * **WARNING:** Never pass user-controlled input. This bypasses all
   * security validation and can lead to SQL injection.
   */
  export function unsafe(str: string): Expression<any> {
    const node: RawNode = { type: "raw", sql: str, params: [] }
    return brandExpression<any>(node)
  }

  /**
   * Literal value (not parameterized) — for constants.
   */
  export function lit(value: string | number | boolean | null): Expression<any> {
    const node: ExpressionNode = { type: "literal", value }
    return brandExpression<any>(node)
  }
}
