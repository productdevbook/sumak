import type { ColumnRefNode, ExpressionNode, SelectNode } from "../ast/nodes.ts"
import { ASTWalker } from "../ast/walker.ts"
import { InvalidQueryError, UnknownAliasError, UnknownColumnError } from "../errors.ts"
import type { Problem } from "../problem.ts"
import type { Computed, Plain } from "../schema/types.ts"
import { column } from "./expression.ts"
import type { Expression } from "./expression.ts"
import { sharedRows } from "./known-columns.ts"
import type { ScopeSource } from "./known-columns.ts"

/** The tables a query can see: alias -> the row that alias contributes. */
export type Scope = { readonly [alias: string]: { readonly [column: string]: unknown } }

export type Merge<A, B> = {
  [K in keyof A | keyof B]: K extends keyof B ? B[K] : K extends keyof A ? A[K] : never
}

/** Every column of a row as an expression. */
export type Cols<R> = { readonly [K in keyof R & string]: Expression<Plain<R[K]>> }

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
export type AmbiguousName<S> =
  IsUnion<keyof S> extends false
    ? never
    : { [K in ColumnNames<S>]: IsUnion<OwnerOf<S, K>> extends true ? K : never }[ColumnNames<S>]

export type TypeOfColumn<S, K extends string> = {
  [A in keyof S]: K extends keyof S[A] ? Plain<S[A][K]> : never
}[keyof S]

type ColumnKey<K, V> = V extends null ? K : V extends Computed<any> | null ? never : K

/** The columns of a row without its computed fields. */
export type Stored<R> = [Extract<R[keyof R], Computed<any>>] extends [never]
  ? R
  : { [K in keyof R as ColumnKey<K, R[K]>]: R[K] }

export type StoredScope<S> = { [A in keyof S]: Stored<S[A]> }

type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (
  x: infer I,
) => void
  ? I
  : never

/** The row `selectAll()` returns: every column of every table in scope, without computed fields. */
export type AllColumns<S> = Merge<UnionToIntersection<StoredScope<S>[keyof S]>, {}>

export function tableProxies(sources: readonly ScopeSource[]): unknown {
  const find = (alias: string | symbol) =>
    typeof alias === "string" ? sources.find((s) => s.alias === alias) : undefined
  return new Proxy(Object.create(null) as object, {
    get(_target, alias) {
      if (typeof alias === "symbol") return undefined
      const source = find(alias)
      if (source === undefined) {
        throw new UnknownAliasError({ alias, inScope: sources.map((s) => s.alias) })
      }
      return columnsOf(source)
    },
    has: (_target, alias) => find(alias) !== undefined,
    ownKeys: () => sources.map((s) => s.alias),
    getOwnPropertyDescriptor: (_target, alias) => {
      const source = find(alias)
      return source === undefined
        ? undefined
        : { enumerable: true, configurable: true, value: columnsOf(source) }
    },
  })
}

/**
 * What the callbacks of a statement get, made on the first use. Builders hand it on for as long as
 * the statement reads the same tables, so ten conditions share one.
 */
export class SharedScope {
  readonly #load: () => readonly ScopeSource[]
  #sources: readonly ScopeSource[] | undefined
  #tables: unknown

  constructor(load: () => readonly ScopeSource[]) {
    this.#load = load
  }

  get sources(): readonly ScopeSource[] {
    return (this.#sources ??= this.#load())
  }

  get tables(): unknown {
    return (this.#tables ??= tableProxies(this.sources))
  }
}

/** Names that `await`, `JSON.stringify()` and log tools read from any object. */
const PROBED: ReadonlySet<string> = new Set(["then", "toJSON", "$$typeof"])

/** An alias is written in the code; a program that makes them up gets rows of its own. */
const MOST_ALIASES = 100

type Row = Readonly<Record<string, Expression<unknown>>>

/**
 * Every column and computed field of one source as an expression. The row of a table of the schema
 * is made once for each alias, so its columns are too.
 */
export function columnsOf(source: ScopeSource): Row {
  const shared = sharedRows(source.columns)
  if (shared === undefined) return rowOf(source)
  let row = shared.get(source.alias)
  if (row === undefined) {
    row = rowOf(source)
    if (shared.size < MOST_ALIASES) shared.set(source.alias, row)
  }
  return row as Row
}

function rowOf(source: ScopeSource): Row {
  const { alias, columns: known } = source
  const cache = new Map<string, Expression<unknown>>()
  const row: object = new Proxy(Object.create(null) as object, {
    get(_target, name) {
      if (typeof name === "symbol") return undefined
      let expr = cache.get(name)
      if (expr === undefined) {
        if (known === undefined || known.has(name)) expr = column(name, alias)
        else {
          const fields = known.computed?.find((f) => f.names.includes(name))
          if (fields !== undefined) expr = fields.field(name, row)
          else if (PROBED.has(name)) return undefined
          else {
            throw new UnknownColumnError({
              table: alias,
              column: name,
              known: [...known.names(), ...computedNames([source])],
            })
          }
        }
        Object.freeze(expr)
        cache.set(name, expr)
      }
      return expr
    },
  })
  return row as Row
}

export function computedNames(sources: readonly ScopeSource[]): ReadonlySet<string> {
  return new Set(sources.flatMap((s) => s.columns?.computed?.flatMap((f) => f.names) ?? []))
}

/** The expression a bare name stands for when it is a computed field and not a column. */
export function computedNode(
  name: string,
  sources: readonly ScopeSource[],
): ExpressionNode | undefined {
  const owners = sources.filter((s) => s.columns?.computed?.some((f) => f.names.includes(name)))
  if (owners.length === 0) return undefined
  if (owners.length > 1 || sources.some((s) => s.columns?.has(name))) {
    throw new InvalidQueryError(`"${name}" is ambiguous: select it with a callback`)
  }
  return columnsOf(owners[0]!)[name]!.node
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
