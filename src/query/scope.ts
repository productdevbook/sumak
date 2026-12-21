import type { ColumnRefNode, ExpressionNode, SelectNode } from "../ast/nodes.ts"
import { ASTWalker } from "../ast/walker.ts"
import { UnknownAliasError } from "../errors.ts"
import type { Problem } from "../schema/schema-types.ts"
import { column } from "./expression.ts"
import type { Expression } from "./expression.ts"

/** The tables a query can see: alias -> the row that alias contributes. */
export type Scope = { readonly [alias: string]: { readonly [column: string]: unknown } }

export type Merge<A, B> = {
  [K in keyof A | keyof B]: K extends keyof B ? B[K] : K extends keyof A ? A[K] : never
}

/** Every column of a row as an expression. */
export type Cols<R> = { readonly [K in keyof R & string]: Expression<R[K]> }

/** What a callback receives: each alias in scope, with its columns. */
export type Tables<S> = { readonly [A in keyof S & string]: Cols<S[A]> }

export type NullRow<R> = { [K in keyof R]: R[K] | null }

/** After a RIGHT or FULL join every table that was already there may have no row. */
export type NullScope<S> = { [A in keyof S]: NullRow<S[A]> }

export type IsUnion<U, C = U> = U extends unknown ? ([C] extends [U] ? false : true) : never

type ColumnNames<S> = { [A in keyof S]: keyof S[A] & string }[keyof S]

/** The alias that owns column `K`: a union when more than one table has it. */
export type OwnerOf<S, K extends string> = {
  [A in keyof S]: K extends keyof S[A] ? A : never
}[keyof S]

/** Every column name some table in scope has. */
export type ColumnName<S> = ColumnNames<S>

/** Column names that exactly one table in scope has: the ones `select("id")` may use. */
export type UniqueName<S> =
  IsUnion<keyof S> extends false
    ? ColumnNames<S>
    : { [K in ColumnNames<S>]: IsUnion<OwnerOf<S, K>> extends true ? never : K }[ColumnNames<S>]

type LastOf<U> =
  UnionToIntersection<U extends unknown ? () => U : never> extends () => infer L ? L : never

type Owners<U extends string, K extends string, Last extends string = LastOf<U> & string> = [
  Exclude<U, Last>,
] extends [never]
  ? `${Last}.${K}`
  : `${Last}.${K} and ${Owners<Exclude<U, Last>, K>}`

/**
 * Checks one named column instead of computing every unambiguous name: a name that more than one
 * table has is refused unless it is an output alias.
 */
export type Unambiguous<S, O, K extends string> =
  IsUnion<keyof S> extends false
    ? unknown
    : K extends keyof O
      ? unknown
      : IsUnion<OwnerOf<S, K>> extends true
        ? Problem<`ambiguous column "${K}": ${Owners<OwnerOf<S, K> & string, K>}; select it with a callback`>
        : unknown

/** Column names that more than one table in scope has. */
export type AmbiguousName<S> = Exclude<ColumnNames<S>, UniqueName<S>>

export type TypeOfColumn<S, K extends string> = {
  [A in keyof S]: K extends keyof S[A] ? S[A][K] : never
}[keyof S]

type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (
  x: infer I,
) => void
  ? I
  : never

/** The row `selectAll()` returns: every column of every table in scope. */
export type AllColumns<S> = Merge<UnionToIntersection<S[keyof S]>, {}>

export function tableProxies(aliases: readonly string[]): unknown {
  return new Proxy(Object.create(null) as object, {
    get(_target, alias) {
      if (typeof alias === "symbol") return undefined
      if (!aliases.includes(alias)) {
        throw new UnknownAliasError({ alias, inScope: aliases })
      }
      return columnsOf(alias)
    },
    has: (_target, alias) => typeof alias === "string" && aliases.includes(alias),
    ownKeys: () => [...aliases],
    getOwnPropertyDescriptor: (_target, alias) =>
      typeof alias === "string" && aliases.includes(alias)
        ? { enumerable: true, configurable: true, value: columnsOf(alias) }
        : undefined,
  })
}

function columnsOf(alias: string): object {
  const cache = new Map<string, Expression<unknown>>()
  return new Proxy(Object.create(null) as object, {
    get(_target, name) {
      if (typeof name === "symbol") return undefined
      let expr = cache.get(name)
      if (expr === undefined) {
        expr = column(name, alias)
        cache.set(name, expr)
      }
      return expr
    },
  })
}

/**
 * Drops the table qualifier from every column of one SELECT whose sources are a single table.
 * It stops at nested SELECTs: those were finished by their own builders, and a column in them that
 * names an outer table is a correlation that has to stay qualified.
 */
class Unqualify extends ASTWalker {
  #alias: string
  #entered = false

  constructor(alias: string) {
    super()
    this.#alias = alias
  }

  override visitSelect(node: SelectNode): SelectNode {
    if (this.#entered) return node
    this.#entered = true
    return super.visitSelect(node)
  }

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    if (expr.type === "column_ref" && expr.table === this.#alias) {
      const bare: ColumnRefNode = Object.freeze({ ...expr, table: undefined })
      return bare
    }
    // The text around an embedded column can open a SELECT, where the bare name is another table's.
    if (expr.type === "raw") return expr
    return super.visitExpression(expr)
  }
}

export function unqualify(node: SelectNode, alias: string): SelectNode {
  return new Unqualify(alias).visitSelect(node)
}
