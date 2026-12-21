import { binOp, col, fn, isNull, lit } from "../ast/expression.ts"
import { markInjected } from "../ast/injected.ts"
import type { ExpressionNode, UpdateNode } from "../ast/nodes.ts"
import { QueryFlags } from "../ast/nodes.ts"
import { unwrapPredicate } from "../ast/typed-expression.ts"
import type { ExplainBuilder } from "../builder/explain.ts"
import type { Supports } from "../dialect/features.ts"
import type { OneOptions, RunOptions } from "../driver/execute.ts"
import { assertLabel } from "../driver/statement.ts"
import type { ExecuteResult } from "../driver/types.ts"
import { InvalidConfigError } from "../errors.ts"
import type { SelectRow } from "../schema/types.ts"
import type { CompiledQuery, SQLDialect } from "../types.ts"
import { parseTableRef } from "../utils/table-ref.ts"
import type { Aliased, ExpressionLike } from "./expression.ts"
import type { AnyOf, Gate, In } from "./gate.ts"
import type { ScopeSource } from "./known-columns.ts"
import { writeSources } from "./known-columns.ts"
import type { Merge, Tables, TypeOfColumn, UniqueName } from "./scope.ts"
import { tableProxies } from "./scope.ts"
import type { TableAlias } from "./select.ts"
import type {
  AliasedFields,
  Base,
  FieldTypes,
  NoReturning,
  Predicate,
  Returned,
  SoftDeleteConfig,
  WriteContext,
} from "./write.ts"
import {
  Runner,
  and,
  deepFreeze,
  fieldNodes,
  hasThunks,
  onUpdateAssignments,
  predicateOf,
  starNode,
  unqualifyStatement,
  writeTarget,
} from "./write.ts"

type Row<DB, T extends keyof DB & string> = SelectRow<DB, T>

type Scope<DB, T extends keyof DB & string> = { [K in TableAlias<T>]: Row<DB, T> }

type CanReturn<D extends SQLDialect> = AnyOf<Supports<D, "RETURNING_UPDATE">, In<D, "mssql">>

export type SoftDeleteKind = "delete" | "restore"

function setValue(cfg: SoftDeleteConfig, kind: SoftDeleteKind): ExpressionNode {
  if (kind === "delete") return cfg.flag === "timestamp" ? fn("CURRENT_TIMESTAMP", []) : lit(true)
  return cfg.flag === "timestamp" ? lit(null) : lit(false)
}

function racePredicate(cfg: SoftDeleteConfig, kind: SoftDeleteKind): ExpressionNode {
  const column = col(cfg.column)
  if (kind === "delete") {
    return cfg.flag === "timestamp" ? isNull(column) : binOp("=", column, lit(false))
  }
  return cfg.flag === "timestamp" ? isNull(column, true) : binOp("=", column, lit(true))
}

interface State {
  readonly table: string
  readonly where: ExpressionNode | undefined
  readonly returning: readonly ExpressionNode[]
  readonly allRows: boolean
  readonly label?: string
}

/**
 * `UPDATE t SET <flag> = ... WHERE <your predicate> AND <flag> IS NULL` (and the reverse for restore).
 * The trailing predicate makes the write race-safe against a concurrent restore or delete.
 */
export class SoftDeleteBuilder<
  DB,
  T extends keyof DB & string,
  Dia extends SQLDialect,
  O = NoReturning,
> {
  readonly #ctx: WriteContext
  readonly #cfg: SoftDeleteConfig
  readonly #kind: SoftDeleteKind
  readonly #state: State
  #built: UpdateNode | undefined

  /** @internal use `WriteRoot.softDelete()` and `WriteRoot.restore()` */
  constructor(ctx: WriteContext, cfg: SoftDeleteConfig, kind: SoftDeleteKind, state: State) {
    this.#ctx = ctx
    this.#cfg = cfg
    this.#kind = kind
    this.#state = state
  }

  #next<O2 = O>(patch: Partial<State>): SoftDeleteBuilder<DB, T, Dia, O2> {
    return new SoftDeleteBuilder<DB, T, Dia, O2>(this.#ctx, this.#cfg, this.#kind, {
      ...this.#state,
      ...patch,
    })
  }

  #sources(): ScopeSource[] {
    return writeSources(parseTableRef(this.#state.table), [], this.#ctx.schema, [])
  }

  #tables(): () => unknown {
    return () => tableProxies(this.#sources())
  }

  /**
   * Adds a condition; several calls are joined with AND. A soft delete needs `where()` or
   * `allRows()`.
   *
   * @example
   * ```ts
   * softDeleteDb.softDelete("users").where(({ users }) => users.id.eq(1)).toSQL()
   * // UPDATE "users" SET "deletedAt" = CURRENT_TIMESTAMP WHERE (("id" = $1) AND
   * //   ("deletedAt" IS NULL))
   * // params: [1]
   * ```
   */
  where(predicate: Predicate<Scope<DB, T>>): SoftDeleteBuilder<DB, T, Dia, O> {
    const node = predicateOf(predicate, ".where", this.#tables(), unwrapPredicate)
    return this.#next({ where: and(this.#state.where, "AND", node) })
  }

  /**
   * Soft-deletes every row on purpose.
   *
   * @example
   * ```ts
   * softDeleteDb.softDelete("users").allRows().toSQL()
   * // UPDATE "users" SET "deletedAt" = CURRENT_TIMESTAMP WHERE ("deletedAt" IS NULL)
   * ```
   */
  allRows(): SoftDeleteBuilder<DB, T, Dia, O> {
    return this.#next({ allRows: true })
  }

  /**
   * Returns the named columns of the soft-deleted rows.
   *
   * @example
   * ```ts
   * softDeleteDb.softDelete("users")
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id")
   *   .toSQL()
   * // UPDATE "users" SET "deletedAt" = CURRENT_TIMESTAMP WHERE (("id" = $1) AND
   * //   ("deletedAt" IS NULL)) RETURNING "id"
   * // params: [1]
   * ```
   */
  returning<K extends UniqueName<Scope<DB, T>>>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    ...names: K[]
  ): SoftDeleteBuilder<DB, T, Dia, Merge<Base<O>, { [P in K]: TypeOfColumn<Scope<DB, T>, P> }>>
  returning<R extends Record<string, ExpressionLike<unknown>>>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    fields: (tables: Tables<Scope<DB, T>>) => R,
  ): SoftDeleteBuilder<DB, T, Dia, Merge<Base<O>, FieldTypes<R>>>
  returning<R extends Record<string, ExpressionLike<unknown>>>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    fields: R,
  ): SoftDeleteBuilder<DB, T, Dia, Merge<Base<O>, FieldTypes<R>>>
  returning<A extends Aliased<unknown, string>[]>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    ...items: A
  ): SoftDeleteBuilder<DB, T, Dia, Merge<Base<O>, AliasedFields<A>>>
  returning(this: unknown, ...args: unknown[]): unknown {
    const self = this as SoftDeleteBuilder<DB, T, Dia, O>
    const nodes = fieldNodes(args, "returning", () => self.#sources())
    return self.#next({ returning: [...self.#state.returning, ...nodes] })
  }

  /**
   * Returns every column of the soft-deleted rows.
   *
   * @example
   * ```ts
   * softDeleteDb.softDelete("users")
   *   .where(({ users }) => users.id.eq(1))
   *   .returningAll()
   *   .toSQL()
   * // UPDATE "users" SET "deletedAt" = CURRENT_TIMESTAMP WHERE (("id" = $1) AND
   * //   ("deletedAt" IS NULL)) RETURNING *
   * // params: [1]
   * ```
   */
  returningAll(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
  ): SoftDeleteBuilder<DB, T, Dia, Merge<Base<O>, Row<DB, T>>>
  returningAll(this: unknown): unknown {
    const self = this as SoftDeleteBuilder<DB, T, Dia, O>
    return self.#next({ returning: [...self.#state.returning, starNode()] })
  }

  /**
   * Names the statement in query events, logs and spans. `toSQL()` does not change; with
   * `sumak({ sqlComments: true })` the text sent starts with `/* label=... *\/`. The run option
   * `label` wins over it. Use fixed names written in the code, never a value from a request.
   *
   * @example
   * ```ts
   * softDeleteDb.softDelete("users")
   *   .where(({ users }) => users.id.eq(1))
   *   .label("users.archive")
   *   .toSQL()
   * // UPDATE "users" SET "deletedAt" = CURRENT_TIMESTAMP WHERE (("id" = $1) AND
   * //   ("deletedAt" IS NULL))
   * // params: [1]
   * ```
   */
  label(name: string): SoftDeleteBuilder<DB, T, Dia, O> {
    return this.#next({ label: assertLabel(name) })
  }

  /**
   * Returns the frozen statement node. `db.compile(node)` prints it.
   *
   * @example
   * ```ts
   * const node = softDeleteDb.softDelete("users")
   *   .where(({ users }) => users.id.eq(1))
   *   .build()
   * db.compile(node)
   * // UPDATE "users" SET "deletedAt" = CURRENT_TIMESTAMP WHERE (("id" = $1) AND
   * //   ("deletedAt" IS NULL))
   * // params: [1]
   * ```
   */
  build(): UpdateNode {
    if (this.#built) return this.#built
    const st = this.#state
    const race = markInjected(racePredicate(this.#cfg, this.#kind), "soft-delete")
    const parts = st.table.split(".")
    const name = parts.pop()!
    const table = Object.freeze({
      type: "table_ref" as const,
      name,
      alias: undefined,
      schema: parts.length > 0 ? parts.join(".") : undefined,
    })
    const target = writeTarget(this.#ctx, table)
    const built: UpdateNode = {
      type: "update",
      table,
      set: [
        { column: this.#cfg.column, value: setValue(this.#cfg, this.#kind) },
        ...onUpdateAssignments(target, [this.#cfg.column]),
      ],
      where: st.where ? and(st.where, "AND", race) : race,
      returning: [...st.returning],
      joins: [],
      ctes: [],
      flags: QueryFlags.SoftDeleteApplied,
    }
    if (st.allRows) built.allRows = true
    if (st.label !== undefined) built.label = st.label
    if (this.#kind === "restore") built.softDeleteMode = "include"
    const node = unqualifyStatement(built, name)
    const frozen = deepFreeze(node)
    if (!hasThunks(target, "onUpdateFn")) this.#built = frozen
    return frozen
  }

  /**
   * Compiles the statement to `{ sql, params }`. Nothing is sent to the database. `pretty` puts
   * each clause on a line of its own.
   *
   * @example
   * ```ts
   * softDeleteDb.softDelete("users").where(({ users }) => users.id.eq(1)).toSQL()
   * // UPDATE "users" SET "deletedAt" = CURRENT_TIMESTAMP WHERE (("id" = $1) AND
   * //   ("deletedAt" IS NULL))
   * // params: [1]
   * ```
   */
  toSQL(options?: { pretty?: boolean }): CompiledQuery {
    return this.#runner().toSQL(options)
  }

  /**
   * The statement as text with every value written into it, for a log or a database console. Do
   * not execute it: the run methods bind the values.
   *
   * @example
   * ```ts
   * softDeleteDb.softDelete("users").where(({ users }) => users.id.eq(1)).toDebugSQL()
   * // UPDATE "users" SET "deletedAt" = CURRENT_TIMESTAMP WHERE (("id" = 1) AND
   * //   ("deletedAt" IS NULL))
   * ```
   */
  toDebugSQL(): string {
    return this.#runner().toDebugSQL()
  }

  /**
   * Runs the statement and returns `{ affected }`, the number of rows it changed. Needs a
   * `driver`; without one it throws `MissingDriverError`.
   *
   * @example
   * ```ts
   * const { affected } = await softDeleteDb.softDelete("users")
   *   .where(({ users }) => users.id.eq(1))
   *   .exec()
   * // UPDATE "users" SET "deletedAt" = CURRENT_TIMESTAMP WHERE (("id" = $1) AND
   * //   ("deletedAt" IS NULL))
   * // params: [1]
   * ```
   */
  exec(options?: RunOptions): Promise<ExecuteResult> {
    return this.#runner().exec(options)
  }

  /**
   * Runs the statement and returns every row it returns. Needs `.returning(...)` first:
   * without it the call is a type error, and a JavaScript caller gets `NoReturningError`.
   *
   * @example
   * ```ts
   * const rows = await softDeleteDb.softDelete("users")
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id")
   *   .many()
   * // UPDATE "users" SET "deletedAt" = CURRENT_TIMESTAMP WHERE (("id" = $1) AND
   * //   ("deletedAt" IS NULL)) RETURNING "id"
   * // params: [1]
   * ```
   */
  many(this: Returned<O>, options?: RunOptions): Promise<O[]>
  many(this: unknown, options?: RunOptions): unknown {
    return (this as SoftDeleteBuilder<DB, T, Dia, O>).#runner().many(options)
  }

  /**
   * Runs the statement and returns the one row it must return: `NotFoundError` for none,
   * `TooManyRowsError` for more. Needs `.returning(...)` first.
   *
   * @example
   * ```ts
   * const row = await softDeleteDb.softDelete("users")
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id")
   *   .one()
   * // UPDATE "users" SET "deletedAt" = CURRENT_TIMESTAMP WHERE (("id" = $1) AND
   * //   ("deletedAt" IS NULL)) RETURNING "id"
   * // params: [1]
   * ```
   */
  one(this: Returned<O>, options?: OneOptions): Promise<O>
  one(this: unknown, options?: OneOptions): unknown {
    return (this as SoftDeleteBuilder<DB, T, Dia, O>).#runner().one(options)
  }

  /**
   * Runs the statement and returns its first row, or `null`. Needs `.returning(...)` first.
   *
   * @example
   * ```ts
   * const row = await softDeleteDb.softDelete("users")
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id")
   *   .first()
   * // UPDATE "users" SET "deletedAt" = CURRENT_TIMESTAMP WHERE (("id" = $1) AND
   * //   ("deletedAt" IS NULL)) RETURNING "id"
   * // params: [1]
   * ```
   */
  first(this: Returned<O>, options?: RunOptions): Promise<O | null>
  first(this: unknown, options?: RunOptions): unknown {
    return (this as SoftDeleteBuilder<DB, T, Dia, O>).#runner().first(options)
  }

  /**
   * Returns an `EXPLAIN` of the statement.
   *
   * @example
   * ```ts
   * softDeleteDb.softDelete("users").where(({ users }) => users.id.eq(1)).explain().toSQL()
   * // EXPLAIN UPDATE "users" SET "deletedAt" = CURRENT_TIMESTAMP WHERE (("id" = $1) AND
   * //   ("deletedAt" IS NULL))
   * // params: [1]
   * ```
   */
  explain(options?: {
    analyze?: boolean
    format?: "TEXT" | "JSON" | "YAML" | "XML"
  }): ExplainBuilder {
    return this.#runner().explain(options)
  }

  #runner(): Runner<O> {
    return new Runner<O>(this.#ctx, () => this.build())
  }
}

export function softDeleteOf<DB, T extends keyof DB & string, Dia extends SQLDialect>(
  ctx: WriteContext,
  table: T,
  kind: SoftDeleteKind,
): SoftDeleteBuilder<DB, T, Dia> {
  if (!ctx.softDelete) {
    throw new InvalidConfigError(
      `softDelete()/restore() requires the softDelete plugin to be registered.\n  Add it in sumak({ plugins: [softDelete({ tables: ["${table}"] })] }).`,
    )
  }
  const cfg = ctx.softDelete(table)
  return new SoftDeleteBuilder<DB, T, Dia>(ctx, cfg, kind, {
    table,
    where: undefined,
    returning: [],
    allRows: false,
  })
}
