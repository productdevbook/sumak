import { binOp, col, fn, isNull, lit } from "../ast/expression.ts"
import { markInjected } from "../ast/injected.ts"
import type { ExpressionNode, UpdateNode } from "../ast/nodes.ts"
import { QueryFlags } from "../ast/nodes.ts"
import { unwrapPredicate } from "../ast/typed-expression.ts"
import type { ExplainBuilder } from "../builder/explain.ts"
import type { Supports } from "../dialect/features.ts"
import type { OneOptions } from "../driver/execute.ts"
import type { ExecuteResult } from "../driver/types.ts"
import { InvalidConfigError } from "../errors.ts"
import type { SelectRow } from "../schema/types.ts"
import type { CompiledQuery, SQLDialect } from "../types.ts"
import type { Aliased, ExpressionLike } from "./expression.ts"
import type { AnyOf, Gate, In } from "./gate.ts"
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
  predicateOf,
  starNode,
  unqualifyStatement,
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

  #tables(): () => unknown {
    return () => tableProxies([this.#state.table.split(".").pop()!])
  }

  where(predicate: Predicate<Scope<DB, T>>): SoftDeleteBuilder<DB, T, Dia, O> {
    const node = predicateOf(predicate, ".where", this.#tables(), unwrapPredicate)
    return this.#next({ where: and(this.#state.where, "AND", node) })
  }

  allRows(): SoftDeleteBuilder<DB, T, Dia, O> {
    return this.#next({ allRows: true })
  }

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
    const nodes = fieldNodes(args, "returning", self.#tables())
    return self.#next({ returning: [...self.#state.returning, ...nodes] })
  }

  returningAll(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
  ): SoftDeleteBuilder<DB, T, Dia, Merge<Base<O>, Row<DB, T>>>
  returningAll(this: unknown): unknown {
    const self = this as SoftDeleteBuilder<DB, T, Dia, O>
    return self.#next({ returning: [...self.#state.returning, starNode()] })
  }

  build(): UpdateNode {
    if (this.#built) return this.#built
    const st = this.#state
    const race = markInjected(racePredicate(this.#cfg, this.#kind), "soft-delete")
    const parts = st.table.split(".")
    const name = parts.pop()!
    const built: UpdateNode = {
      type: "update",
      table: Object.freeze({
        type: "table_ref",
        name,
        alias: undefined,
        schema: parts.length > 0 ? parts.join(".") : undefined,
      }),
      set: [{ column: this.#cfg.column, value: setValue(this.#cfg, this.#kind) }],
      where: st.where ? and(st.where, "AND", race) : race,
      returning: [...st.returning],
      joins: [],
      ctes: [],
      flags: QueryFlags.SoftDeleteApplied,
    }
    if (st.allRows) built.allRows = true
    if (this.#kind === "restore") built.softDeleteMode = "include"
    const node = unqualifyStatement(built, name)
    this.#built = deepFreeze(node)
    return this.#built
  }

  toSQL(): CompiledQuery {
    return this.#runner().toSQL()
  }

  exec(options?: { signal?: AbortSignal }): Promise<ExecuteResult> {
    return this.#runner().exec(options)
  }

  many(this: Returned<O>, options?: { signal?: AbortSignal }): Promise<O[]>
  many(this: unknown, options?: { signal?: AbortSignal }): unknown {
    return (this as SoftDeleteBuilder<DB, T, Dia, O>).#runner().many(options)
  }

  one(this: Returned<O>, options?: OneOptions): Promise<O>
  one(this: unknown, options?: OneOptions): unknown {
    return (this as SoftDeleteBuilder<DB, T, Dia, O>).#runner().one(options)
  }

  first(this: Returned<O>, options?: { signal?: AbortSignal }): Promise<O | null>
  first(this: unknown, options?: { signal?: AbortSignal }): unknown {
    return (this as SoftDeleteBuilder<DB, T, Dia, O>).#runner().first(options)
  }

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
