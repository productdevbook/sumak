import type { ExpressionNode, ParamNode, RawNode } from "../ast/nodes.ts"
import { InvalidArgumentError } from "../errors.ts"
import { notifyUnsafeUsage } from "../security.ts"
import { Bound } from "../utils/bind.ts"
import {
  exprSentinel,
  hasParamSentinel,
  identSentinel,
  literalSentinel,
  nameSentinel,
  paramSentinel,
} from "../utils/raw-sentinel.ts"
import { validateDataType } from "../utils/security.ts"
import { Expression, isExpressionValue } from "./expression.ts"
import type { ExpressionLike } from "./expression.ts"

/** What an `sql` template takes between `${` and `}`: a plain value, bound, or an expression. */
export type Interpolated =
  | ExpressionLike<unknown>
  | string
  | number
  | bigint
  | boolean
  | Date
  | Uint8Array
  | null

// oxlint-disable-next-line no-control-regex -- intentional sentinel
const NUMBERED_SENTINEL = /\u0000SUMAK_(PARAM|EXPR)_(\d+)\u0000/g

/** Collects the text of a raw node with what its placeholders stand for. */
class Template {
  #text = ""
  readonly #params: unknown[] = []
  readonly #exprs: ExpressionNode[] = []

  text(text: string): this {
    this.#text += text
    return this
  }

  value(value: unknown): this {
    if (value === undefined || typeof value === "function" || typeof value === "symbol") {
      throw new InvalidArgumentError(
        `sql\`\` cannot bind ${value === undefined ? "undefined; pass null for NULL" : `a ${typeof value}`}.`,
      )
    }
    this.#params.push(value)
    this.#text += paramSentinel(this.#params.length - 1)
    return this
  }

  part(part: unknown): this {
    return isExpressionValue(part) ? this.expression(part.node) : this.value(part)
  }

  expression(node: ExpressionNode): this {
    switch (node.type) {
      case "literal":
        return this.text(literalSentinel(node.value))
      case "column_ref":
        return this.text(identSentinel(node.table ? [node.table, node.column] : [node.column]))
      case "param":
        return node.codec === undefined && node.castType === undefined
          ? this.value(node.value)
          : this.#embed(node)
      case "raw":
        return node.params.length > 0 && !hasParamSentinel(node.sql)
          ? this.#embed(node)
          : this.#merge(node)
      default:
        return this.#embed(node)
    }
  }

  #embed(node: ExpressionNode): this {
    this.#exprs.push(node)
    this.#text += exprSentinel(this.#exprs.length - 1)
    return this
  }

  #merge(node: RawNode): this {
    const params = this.#params.length
    const exprs = this.#exprs.length
    this.#params.push(...node.params)
    this.#exprs.push(...(node.exprs ?? []))
    this.#text += node.sql.replaceAll(NUMBERED_SENTINEL, (_, kind: string, n: string) =>
      kind === "PARAM" ? paramSentinel(Number(n) + params) : exprSentinel(Number(n) + exprs),
    )
    return this
  }

  build<T>(): Expression<T> {
    const node: RawNode = {
      type: "raw",
      sql: this.#text,
      params: Object.freeze(this.#params) as unknown[],
    }
    if (this.#exprs.length > 0) node.exprs = Object.freeze(this.#exprs) as ExpressionNode[]
    return new Expression<T>(Object.freeze(node))
  }
}

function boundParam(kind: "json" | "array", value: unknown, castType?: string): ParamNode {
  const node: ParamNode = { type: "param", index: 0, value: new Bound(kind, value) }
  if (castType !== undefined) node.castType = castType
  return Object.freeze(node)
}

/**
 * Raw SQL with every interpolated value bound as a parameter. An interpolated expression (a
 * column, a function call, a condition, a subquery, another `sql` template) is printed where it
 * stands, for the target dialect, and its parameters are numbered with the rest.
 *
 * @example
 * ```ts
 * db.selectFrom("users")
 *   .select(({ users }) => ({ label: sql<string>`lower(${users.name}) || ${"!"}` }))
 *   .where(({ users }) => sql<boolean>`${users.age.gte(18)} IS TRUE`)
 *   .toSQL()
 * // SELECT lower("users"."name") || $1 AS "label" FROM "users"
 * //   WHERE ("users"."age" >= $2) IS TRUE
 * // params: ["!", 18]
 * ```
 */
export function sql<T = unknown>(
  strings: TemplateStringsArray,
  ...values: Interpolated[]
): Expression<T> {
  const template = new Template()
  for (let i = 0; i < strings.length; i++) {
    template.text(strings[i]!)
    if (i < values.length) template.part(values[i])
  }
  return template.build<T>()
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

  /**
   * A name the database knows, of one to three parts, quoted for the dialect. It is printed as
   * given: a schema key is not translated to its database name (`sql.ref` does that).
   *
   * @example
   * ```ts
   * db.raw`SELECT ${sql.id("users", "name")} FROM ${sql.id("public", "users")}`.toSQL()
   * // SELECT "users"."name" FROM "public"."users"
   * ```
   */
  export function id(...names: [string, string?, string?]): Expression<unknown> {
    const count: number = names.length
    if (count === 0 || count > 3) {
      throw new InvalidArgumentError(`sql.id() takes one to three names, got ${count}.`)
    }
    for (const name of names) {
      if (typeof name !== "string" || name === "" || name.includes("\0")) {
        throw new InvalidArgumentError(
          "sql.id() takes names: each is a string that is not empty and has no NUL character.",
        )
      }
    }
    return new Expression(
      Object.freeze({ type: "raw", sql: nameSentinel(names as string[]), params: [] }),
    )
  }

  /**
   * Joins expressions with a separator, `, ` when none is given. It takes expressions only, never
   * a string: a string would have to be SQL text.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .select("id")
   *   .where(({ users }) =>
   *     sql<boolean>`${sql.join([users.age.gte(18), users.active.eq(true)], sql` AND `)}`,
   *   )
   *   .toSQL()
   * // SELECT "id" FROM "users" WHERE ("users"."age" >= $1) AND ("users"."active" = $2)
   * // params: [18, true]
   * ```
   */
  export function join<T = unknown>(
    parts: readonly ExpressionLike<unknown>[],
    separator?: ExpressionLike<unknown>,
  ): Expression<T> {
    if (!Array.isArray(parts) || parts.length === 0) {
      throw new InvalidArgumentError("sql.join() needs at least one expression")
    }
    for (const part of separator === undefined ? parts : [...parts, separator]) {
      if (!isExpressionValue(part)) {
        throw new InvalidArgumentError(
          `sql.join() takes expressions, got ${part === null ? "null" : typeof part}: use sql\`...\` for text and val() or sql.list() for values.`,
        )
      }
    }
    const template = new Template()
    for (const [i, part] of (parts as readonly ExpressionLike<unknown>[]).entries()) {
      if (i > 0) {
        if (separator === undefined) template.text(", ")
        else template.expression(separator.node)
      }
      template.expression(part.node)
    }
    return template.build<T>()
  }

  /**
   * A parenthesised list, one parameter per value, for `IN`. An empty list throws, because
   * `IN ()` is not SQL.
   *
   * @example
   * ```ts
   * db.raw`SELECT name FROM users WHERE id IN ${sql.list([1, 2, 3])}`.toSQL()
   * // SELECT name FROM users WHERE id IN ($1, $2, $3)
   * // params: [1, 2, 3]
   * ```
   */
  export function list<T = unknown>(values: readonly Interpolated[]): Expression<T> {
    if (!Array.isArray(values)) throw new InvalidArgumentError("sql.list() takes an array")
    if (values.length === 0) throw new InvalidArgumentError("sql.list() needs at least one value")
    const template = new Template().text("(")
    for (const [i, value] of (values as readonly Interpolated[]).entries()) {
      if (i > 0) template.text(", ")
      template.part(value)
    }
    return template.text(")").build<T>()
  }

  /**
   * A JSON value, bound as one parameter that holds its JSON text. PostgreSQL gets a `jsonb` cast.
   *
   * @example
   * ```ts
   * db.raw`SELECT ${sql.json({ a: 1 })} -> 'a'`.toSQL()
   * // SELECT $1::jsonb -> 'a'
   * ```
   */
  export function json<T = unknown>(value: T): Expression<T> {
    return new Expression<T>(boundParam("json", value, "jsonb"))
  }

  /**
   * A PostgreSQL array, bound as one parameter. Give the element type where PostgreSQL cannot
   * infer it. The other databases have no array type and throw.
   *
   * @example
   * ```ts
   * db.raw`SELECT name FROM users WHERE name = ANY(${sql.array(["Ada"], "text")})`.toSQL()
   * // SELECT name FROM users WHERE name = ANY($1::text[])
   * ```
   */
  export function array<T>(values: readonly T[], type?: string): Expression<T[]> {
    if (type !== undefined) validateDataType(type)
    return new Expression<T[]>(
      boundParam("array", values, type === undefined ? undefined : `${type}[]`),
    )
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
