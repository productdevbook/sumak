import type {
  CTENode,
  ExpressionNode,
  InsertMode,
  InsertNode,
  OnConflictNode,
  SelectNode,
  TableRefNode,
} from "../ast/nodes.ts"
import { unwrapPredicate } from "../ast/typed-expression.ts"
import { ASTWalker } from "../ast/walker.ts"
import type { CompiledQueryFn } from "../builder/compiled.ts"
import type { ExplainBuilder } from "../builder/explain.ts"
import type { Supports } from "../dialect/features.ts"
import { assertFeature } from "../dialect/features.ts"
import type { OneOptions } from "../driver/execute.ts"
import type { ExecuteResult } from "../driver/types.ts"
import {
  UnsupportedDialectFeatureError,
  EmptyQueryError,
  ConflictingClausesError,
  InvalidQueryError,
  InvalidArgumentError,
} from "../errors.ts"
import type { Problem } from "../schema/schema-types.ts"
import type { SelectRow } from "../schema/types.ts"
import type { CompiledQuery, SQLDialect } from "../types.ts"
import { parseTableRef } from "../utils/table-ref.ts"
import type { Aliased, ExpressionLike, RowSource } from "./expression.ts"
import type { AnyOf, Gate, In } from "./gate.ts"
import type { Merge, Tables, TypeOfColumn, UniqueName } from "./scope.ts"
import { tableProxies } from "./scope.ts"
import type { TableAlias } from "./select.ts"
import type {
  AliasedFields,
  Base,
  FieldTypes,
  FitsInsert,
  InsertColumns,
  InsertRow,
  NoReturning,
  Predicate,
  Returned,
  UpdateRow,
  WriteContext,
  WriteTarget,
} from "./write.ts"
import {
  DEFAULT_NODE,
  checkWritable,
  Runner,
  assignments,
  deepFreeze,
  fieldNodes,
  predicateOf,
  starNode,
  stripAlias,
  valueNode,
  writeTarget,
} from "./write.ts"

type Row<DB, T extends keyof DB & string> = SelectRow<DB, T>

type Scope<DB, T extends keyof DB & string> = { [K in TableAlias<T>]: Row<DB, T> }

type ConflictScope<DB, T extends keyof DB & string> = Merge<Scope<DB, T>, { excluded: Row<DB, T> }>

type CanReturn<D extends SQLDialect> = AnyOf<Supports<D, "RETURNING">, In<D, "mssql">>

type CanUpsert<D extends SQLDialect> = AnyOf<
  Supports<D, "ON_CONFLICT">,
  Supports<D, "ON_DUPLICATE_KEY_UPDATE">
>

type Target =
  | {
      readonly columns: readonly string[]
      readonly constraint?: undefined
    }
  | { readonly constraint: string; readonly columns?: undefined }

type Action =
  | { readonly kind: "nothing" }
  | {
      readonly kind: "update"
      readonly set: readonly { column: string; value: ExpressionNode }[]
      readonly where: ExpressionNode | undefined
    }

interface Conflict {
  readonly target: Target | undefined
  readonly action: Action
}

export interface InsertState {
  readonly table: TableRefNode
  readonly alias: string
  readonly rows: readonly (readonly (readonly [string, ExpressionNode])[])[]
  readonly source: { readonly columns: readonly string[]; readonly query: SelectNode } | undefined
  readonly defaultValues: boolean
  readonly returning: readonly ExpressionNode[]
  readonly conflict: Conflict | undefined
  readonly insertMode: InsertMode | undefined
  readonly overriding: "SYSTEM" | "USER" | undefined
  readonly ctes: readonly CTENode[]
}

class ExcludedToValues extends ASTWalker {
  override visitExpression(expr: ExpressionNode): ExpressionNode {
    if (expr.type === "column_ref" && expr.table === "excluded") {
      return Object.freeze({
        type: "function_call",
        name: "VALUES",
        args: [Object.freeze({ type: "column_ref", column: expr.column })],
      }) as ExpressionNode
    }
    return super.visitExpression(expr)
  }
}

function outputName(node: ExpressionNode): string | undefined {
  switch (node.type) {
    case "column_ref":
      return node.alias ?? node.column
    case "aliased_expr":
      return node.alias
    case "function_call":
    case "json_access":
    case "window_function":
      return node.alias
    default:
      return undefined
  }
}

function alignColumns(columns: readonly string[], query: SelectNode): SelectNode {
  const names = query.columns.map(outputName)
  if (names.length !== columns.length || names.some((n) => n === undefined)) {
    throw new InvalidQueryError(
      ".fromSelect() needs the query to select named columns (no selectAll()): " +
        `expected [${columns.join(", ")}].`,
    )
  }
  if (names.every((n, i) => n === columns[i])) return query
  if (query.setOp) {
    throw new InvalidQueryError(
      `.fromSelect() lists the columns as [${columns.join(", ")}] but the query selects [${names.join(", ")}]. ` +
        "Put them in the same order: a set operation cannot be reordered.",
    )
  }
  const byName = new Map(query.columns.map((c, i) => [names[i]!, c]))
  return { ...query, columns: columns.map((c) => byName.get(c)!) }
}

export class InsertBuilder<
  DB,
  T extends keyof DB & string,
  Dia extends SQLDialect,
  O = NoReturning,
> {
  readonly #ctx: WriteContext
  readonly #state: InsertState
  #built: InsertNode | undefined

  /** @internal use `WriteRoot.insertInto()` */
  constructor(ctx: WriteContext, state: InsertState) {
    this.#ctx = ctx
    this.#state = state
  }

  #next<O2 = O>(patch: Partial<InsertState>): InsertBuilder<DB, T, Dia, O2> {
    return new InsertBuilder<DB, T, Dia, O2>(this.#ctx, { ...this.#state, ...patch })
  }

  #tables(): () => unknown {
    return () => tableProxies([this.#state.alias])
  }

  #assertSource(kind: string): void {
    const st = this.#state
    const has =
      st.rows.length > 0
        ? "values()"
        : st.source
          ? "fromSelect()"
          : st.defaultValues
            ? "defaultValues()"
            : undefined
    if (has !== undefined && has !== kind) {
      throw new ConflictingClausesError(
        `.${kind.replace("()", "")}() cannot be combined with .${has.replace("()", "")}(): an INSERT has one source of rows.`,
      )
    }
  }

  values(rows: InsertRow<DB[T]> | readonly InsertRow<DB[T]>[]): InsertBuilder<DB, T, Dia, O> {
    this.#assertSource("values()")
    const list: readonly unknown[] = Array.isArray(rows) ? rows : [rows]
    if (list.length === 0) {
      throw new EmptyQueryError(
        ".values([]) requires at least one row: an empty array would emit an INSERT with no VALUES.",
      )
    }
    const target = writeTarget(this.#ctx, this.#state.table)
    const added = list.map((row) => {
      if (typeof row !== "object" || row === null || Array.isArray(row)) {
        throw new InvalidArgumentError(".values() takes a row object or an array of them.")
      }
      const entries: (readonly [string, ExpressionNode])[] = []
      for (const [column, value] of Object.entries(row)) {
        if (value === undefined) continue
        checkWritable(target, column)
        entries.push([column, valueNode(value, target, column)])
      }
      return entries
    })
    return this.#next({ rows: [...this.#state.rows, ...added] })
  }

  fromSelect<K extends InsertColumns<DB[T]>, R>(
    columns: readonly [K, ...K[]],
    query: RowSource<R> & FitsInsert<DB[T], K, R>,
  ): InsertBuilder<DB, T, Dia, O> {
    this.#assertSource("fromSelect()")
    if (new Set(columns).size !== columns.length) {
      throw new ConflictingClausesError(
        `.fromSelect() lists a column twice: [${columns.join(", ")}].`,
      )
    }
    return this.#next({ source: { columns, query: query.build() } })
  }

  defaultValues(): InsertBuilder<DB, T, Dia, O> {
    this.#assertSource("defaultValues()")
    return this.#next({ defaultValues: true })
  }

  orIgnore(
    this: Gate<Dia, Supports<Dia, "INSERT_OR_IGNORE">, "INSERT OR IGNORE">,
  ): InsertBuilder<DB, T, Dia, O>
  orIgnore(this: unknown): unknown {
    return (this as InsertBuilder<DB, T, Dia, O>).#next({ insertMode: "INSERT OR IGNORE" })
  }

  orReplace(
    this: Gate<Dia, Supports<Dia, "INSERT_OR_IGNORE">, "INSERT OR REPLACE">,
  ): InsertBuilder<DB, T, Dia, O>
  orReplace(this: unknown): unknown {
    return (this as InsertBuilder<DB, T, Dia, O>).#next({ insertMode: "INSERT OR REPLACE" })
  }

  overridingSystemValue(
    this: Gate<Dia, Supports<Dia, "INSERT_OVERRIDING">, "OVERRIDING SYSTEM VALUE">,
  ): InsertBuilder<DB, T, Dia, O>
  overridingSystemValue(this: unknown): unknown {
    return (this as InsertBuilder<DB, T, Dia, O>).#next({ overriding: "SYSTEM" })
  }

  overridingUserValue(
    this: Gate<Dia, Supports<Dia, "INSERT_OVERRIDING">, "OVERRIDING USER VALUE">,
  ): InsertBuilder<DB, T, Dia, O>
  overridingUserValue(this: unknown): unknown {
    return (this as InsertBuilder<DB, T, Dia, O>).#next({ overriding: "USER" })
  }

  onConflict(
    this: Gate<Dia, Supports<Dia, "ON_CONFLICT_CONSTRAINT">, "ON CONFLICT ON CONSTRAINT">,
    target: { constraint: string },
  ): ConflictBuilder<DB, T, Dia, O, true>
  onConflict(this: Gate<Dia, CanUpsert<Dia>, "ON CONFLICT">): ConflictBuilder<DB, T, Dia, O, false>
  onConflict(
    this: Gate<Dia, CanUpsert<Dia>, "ON CONFLICT">,
    target: readonly [keyof DB[T] & string, ...(keyof DB[T] & string)[]],
  ): ConflictBuilder<DB, T, Dia, O, true>
  onConflict(this: unknown, target?: readonly string[] | { constraint: string }): unknown {
    const self = this as InsertBuilder<DB, T, Dia, O>
    let resolved: Target | undefined
    if (target === undefined) {
      resolved = undefined
    } else if (Array.isArray(target)) {
      resolved = { columns: target as readonly string[] }
    } else {
      resolved = { constraint: (target as { constraint: string }).constraint }
    }
    return new ConflictBuilder<DB, T, Dia, O, boolean>(
      self.#state.alias,
      resolved,
      (conflict) => self.#next({ conflict }),
      writeTarget(self.#ctx, self.#state.table),
    )
  }

  returning<K extends UniqueName<Scope<DB, T>>>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    ...names: K[]
  ): InsertBuilder<DB, T, Dia, Merge<Base<O>, { [P in K]: TypeOfColumn<Scope<DB, T>, P> }>>
  returning<R extends Record<string, ExpressionLike<unknown>>>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    fields: (tables: Tables<Scope<DB, T>>) => R,
  ): InsertBuilder<DB, T, Dia, Merge<Base<O>, FieldTypes<R>>>
  returning<R extends Record<string, ExpressionLike<unknown>>>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    fields: R,
  ): InsertBuilder<DB, T, Dia, Merge<Base<O>, FieldTypes<R>>>
  returning<A extends Aliased<unknown, string>[]>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    ...items: A
  ): InsertBuilder<DB, T, Dia, Merge<Base<O>, AliasedFields<A>>>
  returning(this: unknown, ...args: unknown[]): unknown {
    const self = this as InsertBuilder<DB, T, Dia, O>
    const nodes = fieldNodes(args, "returning", self.#tables())
    return self.#next({ returning: [...self.#state.returning, ...nodes] })
  }

  returningAll(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
  ): InsertBuilder<DB, T, Dia, Merge<Base<O>, Row<DB, T>>>
  returningAll(this: unknown): unknown {
    const self = this as InsertBuilder<DB, T, Dia, O>
    return self.#next({ returning: [...self.#state.returning, starNode()] })
  }

  with<N extends string, R>(
    name: N,
    query: RowSource<R>,
    options?: { recursive?: boolean },
  ): InsertBuilder<DB & { [K in N]: R }, T, Dia, O> {
    const cte: CTENode = { name, query: query.build(), recursive: options?.recursive === true }
    return this.#next({ ctes: [...this.#state.ctes, cte] }) as unknown as InsertBuilder<
      DB & { [K in N]: R },
      T,
      Dia,
      O
    >
  }

  $call<R>(fn: (query: InsertBuilder<DB, T, Dia, O>) => R): R {
    return fn(this)
  }

  $if(
    condition: boolean,
    apply: (query: InsertBuilder<DB, T, Dia, O>) => InsertBuilder<DB, T, Dia, O>,
  ): InsertBuilder<DB, T, Dia, O> {
    return condition ? apply(this) : this
  }

  build(): InsertNode {
    if (this.#built) return this.#built
    const st = this.#state
    let columns: string[] = []
    let values: ExpressionNode[][] = []
    let source: SelectNode | undefined
    if (st.source) {
      columns = [...st.source.columns]
      source = alignColumns(st.source.columns, st.source.query)
    } else if (st.rows.length > 0) {
      const seen = new Set<string>()
      for (const row of st.rows) for (const [c] of row) seen.add(c)
      columns = [...seen]
      if (columns.length === 0) {
        throw new EmptyQueryError(
          ".values({}) requires at least one column: an empty object would produce invalid SQL. " +
            "Use .defaultValues() for `INSERT ... DEFAULT VALUES`.",
        )
      }
      const missing = st.rows.some((row) => row.length !== columns.length)
      if (missing && this.#ctx.dialect.name === "sqlite") {
        throw new UnsupportedDialectFeatureError(
          "sqlite",
          ".values() rows that omit different columns (SQLite has no DEFAULT in VALUES: give every row the same columns, or insert the rows separately)",
        )
      }
      values = st.rows.map((row) => {
        const byColumn = new Map(row)
        return columns.map((c) => byColumn.get(c) ?? DEFAULT_NODE)
      })
    } else if (!st.defaultValues) {
      throw new EmptyQueryError(
        "The INSERT has nothing to insert: call .values(), .fromSelect() or .defaultValues().",
      )
    }
    const node: InsertNode = {
      type: "insert",
      table: st.table,
      columns,
      values,
      returning: st.returning.map((r) => stripAlias(r, st.alias)),
      ctes: [...st.ctes],
    }
    if (source) node.source = source
    if (st.defaultValues) node.defaultValues = true
    if (st.insertMode) node.insertMode = st.insertMode
    if (st.overriding) node.overriding = st.overriding
    if (st.conflict) this.#applyConflict(node, st.conflict)
    this.#built = deepFreeze(node)
    return this.#built
  }

  #applyConflict(node: InsertNode, conflict: Conflict): void {
    const { target, action } = conflict
    if (target?.constraint !== undefined)
      assertFeature(this.#ctx.dialect.name, "ON_CONFLICT_CONSTRAINT")
    if (this.#ctx.dialect.name !== "mysql") {
      const out: OnConflictNode = {
        columns: target?.columns ? [...target.columns] : [],
        action: action.kind === "nothing" ? "nothing" : { set: [...action.set] },
      }
      if (target?.constraint) out.constraint = target.constraint
      if (action.kind === "update" && action.where) out.where = action.where
      node.onConflict = out
      return
    }
    if (action.kind === "update" && action.where) {
      throw new UnsupportedDialectFeatureError(
        "mysql",
        ".doUpdate(set, where) (ON DUPLICATE KEY UPDATE cannot take a condition)",
      )
    }
    const rewrite = new ExcludedToValues()
    if (action.kind === "nothing") {
      const column = target?.columns?.[0] ?? node.columns[0]
      if (column === undefined) {
        throw new UnsupportedDialectFeatureError(
          "mysql",
          ".doNothing() without a conflict target (pass a target to onConflict([...]))",
        )
      }
      node.onDuplicateKeyUpdate = [
        { column, value: Object.freeze({ type: "column_ref", column }) as ExpressionNode },
      ]
      return
    }
    node.onDuplicateKeyUpdate = action.set.map((s) => ({
      column: s.column,
      value: rewrite.visitExpression(s.value),
    }))
  }

  toSQL(): CompiledQuery {
    return this.#runner().toSQL()
  }

  exec(options?: { signal?: AbortSignal }): Promise<ExecuteResult> {
    return this.#runner().exec(options)
  }

  many(this: Returned<O>, options?: { signal?: AbortSignal }): Promise<O[]>
  many(this: unknown, options?: { signal?: AbortSignal }): unknown {
    return (this as InsertBuilder<DB, T, Dia, O>).#runner().many(options)
  }

  one(this: Returned<O>, options?: OneOptions): Promise<O>
  one(this: unknown, options?: OneOptions): unknown {
    return (this as InsertBuilder<DB, T, Dia, O>).#runner().one(options)
  }

  first(this: Returned<O>, options?: { signal?: AbortSignal }): Promise<O | null>
  first(this: unknown, options?: { signal?: AbortSignal }): unknown {
    return (this as InsertBuilder<DB, T, Dia, O>).#runner().first(options)
  }

  explain(options?: {
    analyze?: boolean
    format?: "TEXT" | "JSON" | "YAML" | "XML"
  }): ExplainBuilder {
    return this.#runner().explain(options)
  }

  toCompiled<P extends Record<string, unknown> = Record<string, unknown>>(): CompiledQueryFn<P, O> {
    return this.#runner().toCompiled<P>()
  }

  #runner(): Runner<O> {
    return new Runner<O>(this.#ctx, () => this.build())
  }
}

export class ConflictBuilder<
  DB,
  T extends keyof DB & string,
  Dia extends SQLDialect,
  O,
  HasTarget extends boolean,
> {
  readonly #alias: string
  readonly #target: Target | undefined
  readonly #done: (conflict: Conflict) => unknown
  readonly #write: WriteTarget | undefined

  /** @internal */
  constructor(
    alias: string,
    target: Target | undefined,
    done: (conflict: Conflict) => unknown,
    write?: WriteTarget,
  ) {
    this.#alias = alias
    this.#target = target
    this.#done = done
    this.#write = write
  }

  doNothing(): InsertBuilder<DB, T, Dia, O> {
    return this.#done({ target: this.#target, action: { kind: "nothing" } }) as InsertBuilder<
      DB,
      T,
      Dia,
      O
    >
  }

  doUpdate(
    this: HasTarget extends true
      ? unknown
      : Problem<"doUpdate() needs a conflict target: pass the columns to onConflict([...])">,
    set: UpdateRow<DB[T]> | ((tables: Tables<ConflictScope<DB, T>>) => UpdateRow<DB[T]>),
    where?: Predicate<ConflictScope<DB, T>>,
  ): InsertBuilder<DB, T, Dia, O>
  doUpdate(this: unknown, set: unknown, where?: unknown): unknown {
    const self = this as ConflictBuilder<DB, T, Dia, O, boolean>
    if (self.#target === undefined) {
      throw new EmptyQueryError(
        ".doUpdate() needs a conflict target: pass the columns to onConflict([...]). Without one only .doNothing() is valid.",
      )
    }
    const tables = () => tableProxies([self.#alias, "excluded"])
    const assigned = assignments(set, tables, "doUpdate", self.#write)
    const condition =
      where === undefined
        ? undefined
        : predicateOf(where, ".doUpdate where", tables, unwrapPredicate)
    return self.#done({
      target: self.#target,
      action: { kind: "update", set: assigned, where: condition },
    })
  }
}

export function insertInto<DB, T extends keyof DB & string, Dia extends SQLDialect>(
  ctx: WriteContext,
  table: T,
): InsertBuilder<DB, T, Dia> {
  const ref = parseTableRef(table)
  return new InsertBuilder<DB, T, Dia>(ctx, {
    table: Object.freeze(ref),
    alias: ref.name,
    rows: [],
    source: undefined,
    defaultValues: false,
    returning: [],
    conflict: undefined,
    insertMode: undefined,
    overriding: undefined,
    ctes: [],
  })
}
