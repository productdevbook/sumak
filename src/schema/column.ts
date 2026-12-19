import type { ForeignKeyAction } from "../ast/ddl-nodes.ts"
import type { ExpressionNode } from "../ast/nodes.ts"
import type { Expression } from "../ast/typed-expression.ts"
import { InvalidSchemaError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import { quoteStringLiteral } from "../utils/security.ts"
import {
  arrayCodec,
  bigintCodec,
  bigintNumberCodec,
  booleanCodec,
  dateCodec,
  jsonCodec,
  numericCodec,
  numericNumberCodec,
  timeCodec,
  timestampCodec,
  timestamptzCodec,
  uuidCodec,
} from "./codec.ts"
import type { Codec } from "./codec.ts"

/**
 * Column-level CHECK constraint metadata. Captured on the builder and
 * lowered to a {@link ColumnDefinitionNode.check} by the migration diff
 * engine (or directly by DDL emitters that walk {@link ColumnDef}).
 *
 * The expression may be:
 * - a raw SQL fragment (will flow through `sql.unsafe` — caller is
 *   responsible for the content; CHECK expressions are defined at
 *   schema-design time, not accepted from user input);
 * - a sumak {@link Expression} produced via `sql\`...\`` or builder
 *   helpers, in which case the pre-built AST node is reused verbatim.
 */
export interface ColumnCheckDef {
  readonly name?: string
  readonly sql: string
  readonly params?: readonly unknown[]
  readonly node?: ExpressionNode
}

/**
 * Generated column descriptor. When set, the column is emitted as
 * `GENERATED ALWAYS AS (<expression>) [STORED]`. `stored: true` is
 * PG-12+ (persisted to disk); omitting it yields VIRTUAL on MySQL /
 * MSSQL and is a syntax error on SQLite (all SQLite generated
 * columns have to be marked one or the other — the DDL printer
 * already throws a helpful error in that case).
 */
export interface GeneratedDef {
  readonly expression: ExpressionNode
  readonly stored?: boolean
}

export interface ColumnDef {
  readonly dataType: string
  /** Set by `customType`: the type per dialect. A dialect without an entry is refused when DDL is printed. */
  readonly dialectTypes?: Partial<Record<SQLDialect, string>>
  readonly isNotNull: boolean
  readonly hasDefault: boolean
  /** Literal default value. Set when the caller wrote `.defaultTo(123)`. */
  readonly defaultValue?: unknown
  /**
   * Expression default AST. Set when the caller wrote
   * `.defaultTo(sql\`CURRENT_TIMESTAMP\`)` or `.defaultTo(sql\`gen_random_uuid()\`)`.
   * The migration diff engine prefers this over `defaultValue` when
   * emitting a `DEFAULT` clause on `CREATE TABLE`.
   */
  readonly defaultExpression?: ExpressionNode
  readonly isPrimaryKey: boolean
  readonly isUnique: boolean
  /**
   * PG 15+ `UNIQUE NULLS NOT DISTINCT` on the column. Set via
   * `.unique({ nullsNotDistinct: true })`. Only meaningful when
   * {@link isUnique} is true — the diff engine threads this onto
   * `ColumnDefinitionNode.uniqueNullsNotDistinct` and the DDL printer
   * emits `NULLS NOT DISTINCT` on PG and throws on
   * MySQL/SQLite/MSSQL.
   */
  readonly uniqueNullsNotDistinct?: boolean
  readonly isGenerated: boolean
  /** Set by `namedEnum().column()`; `defineSchema` requires the enum to be listed. */
  readonly enumName?: string
  /**
   * `GENERATED ALWAYS AS (<expr>) [STORED]` descriptor. When set, the
   * column's value is computed from the expression and cannot be
   * written via INSERT / UPDATE — enforced at the DB; sumak's typed
   * builders treat it as a read-only column at the type layer when
   * the schema DSL is used.
   */
  readonly generated?: GeneratedDef
  readonly check?: ColumnCheckDef
  readonly references?: {
    table: string
    column: string
    onDelete?: ForeignKeyAction
    onUpdate?: ForeignKeyAction
  }
  /**
   * Optional human-readable comment attached to the column. Set via
   * `.comment("…")` on the column builder; threaded onto
   * {@link ColumnDefinitionNode.comment} by the diff engine and into
   * either a standalone {@link CommentNode} (PG) or an inline `COMMENT
   * 'text'` clause inside `CREATE TABLE` (MySQL) at print time. SQLite
   * and MSSQL refuse via `UnsupportedDialectFeatureError`. See
   * {@link FEATURES.OBJECT_COMMENTS}.
   */
  readonly comment?: string
  /** How a value is bound against this column and read back from it; set by the column factories. */
  readonly codec?: Codec
  /** The database name set by `.name()`; without it the key, cased by the schema. */
  readonly name?: string
  /** Set by `.array()`: the declared dimensions, which PostgreSQL stores but does not enforce. */
  readonly arrayDims?: number
}

export class ColumnBuilder<S, I = S, U = I, D extends boolean = boolean, R extends string = never> {
  /** @internal */
  readonly _def: ColumnDef

  /**
   * Phantom branded fields — carry type info for indexed access.
   * tsgo resolves `C["__select"]` via O(1) symbol table lookup,
   * avoiding conditional type evaluation entirely.
   */
  declare readonly __select: S
  declare readonly __insert: I
  declare readonly __update: U
  declare readonly __hasDefault: D
  /** The `table.column` this column references. A function type so a column with a reference still fits `ColumnBuilder<any, any, any>`. */
  declare readonly __ref: (ref: R) => void

  constructor(dataType: string, def?: Partial<ColumnDef>) {
    this._def = {
      dataType,
      isNotNull: false,
      hasDefault: false,
      isPrimaryKey: false,
      isUnique: false,
      isGenerated: false,
      ...def,
    }
  }

  /**
   * Narrows the select, insert and update types of the column to `V` and changes nothing else:
   * not the DDL, not the codec. A `.references()` column is typed by its own factory, so write
   * `$type` on the referencing column too.
   *
   * ```ts
   * import { text } from "sumak/schema"
   *
   * type UserId = string & { readonly __brand: "UserId" }
   * text().$type<UserId>()
   * ```
   */
  $type<V extends NonNullable<S>>(): ColumnBuilder<Retype<S, V>, Retype<I, V>, Retype<U, V>, D, R> {
    return this as any
  }

  /**
   * An array of this column's type, PostgreSQL only: `text().array()` is `text[]`,
   * `integer().array(2)` is `integer[][]`. The dimensions are documentation: PostgreSQL accepts a
   * value of any depth in a column declared with another. An element is `null` where the column
   * is nullable, so write `.notNull()` before `.array()` for elements that cannot be `null`.
   * Every other dialect refuses the column when DDL is printed.
   *
   * ```ts
   * import { integer, text } from "sumak/schema"
   *
   * text().notNull().array() // string[]
   * integer().notNull().array(2) // number[][]
   * ```
   */
  array<const N extends ArrayDims = 1>(
    dimensions?: N,
  ): ColumnBuilder<ArrayOf<S, N>, ArrayOf<I, N>, ArrayOf<U, N>, D, R> {
    const dims: number = dimensions ?? 1
    if (!Number.isInteger(dims) || dims < 1 || dims > 6) {
      throw new InvalidSchemaError("array(): the dimensions must be an integer from 1 to 6")
    }
    const { dataType, dialectTypes, codec } = this._def
    if (this._def.arrayDims !== undefined) {
      throw new InvalidSchemaError(
        `array(): the column is already an array of ${this._def.arrayDims} dimension(s); pass the dimensions to one call`,
      )
    }
    if (/^(big|small)?serial$/.test(dataType.trim())) {
      throw new InvalidSchemaError(`array(): ${dataType} cannot be an array`)
    }
    const suffix = "[]".repeat(dims)
    return new ColumnBuilder(`${dataType}${suffix}`, {
      ...this._def,
      dataType: `${dataType}${suffix}`,
      arrayDims: dims,
      codec: arrayCodec(codec, dims),
      ...(dialectTypes === undefined
        ? {}
        : {
            dialectTypes:
              dialectTypes.pg === undefined ? {} : { pg: `${dialectTypes.pg}${suffix}` },
          }),
    }) as any
  }

  notNull(): ColumnBuilder<
    Exclude<S, null>,
    [D] extends [true] ? Exclude<I, null> : Exclude<I, null | undefined>,
    Exclude<U, null>,
    D,
    R
  > {
    return new ColumnBuilder(this._def.dataType, { ...this._def, isNotNull: true })
  }

  /**
   * Attach a default value or default-generating expression.
   *
   * Two call shapes:
   *
   * ```ts
   * import { sql } from "sumak"
   * import { boolean, timestamp, uuid } from "sumak/schema"
   *
   * boolean().defaultTo(true) // literal
   * timestamp().defaultTo(sql`CURRENT_TIMESTAMP`) // expression
   * uuid().defaultTo(sql`gen_random_uuid()`) // PG expression
   * ```
   *
   * When a sumak `Expression` is passed, the AST node is preserved
   * on `ColumnDef.defaultExpression` and the DDL printer emits the
   * expression verbatim in the `DEFAULT` clause (with dialect-aware
   * quoting for any column refs). Literal values take the legacy
   * path via `ColumnDef.defaultValue`. Expression defaults mark the
   * column as optional on insert — the DB fills the value, the
   * INSERT row can omit the column.
   */
  defaultTo(
    value: Exclude<I, undefined> | Expression<Exclude<I, undefined>>,
  ): ColumnBuilder<S, I | undefined, U, true, R> {
    const isExpr =
      value !== null &&
      typeof value === "object" &&
      "node" in (value as unknown as { node?: unknown })
    if (isExpr) {
      const node = (value as unknown as { node: ExpressionNode }).node
      return new ColumnBuilder(this._def.dataType, {
        ...this._def,
        hasDefault: true,
        defaultExpression: node,
      })
    }
    return new ColumnBuilder(this._def.dataType, {
      ...this._def,
      hasDefault: true,
      defaultValue: value as unknown,
    })
  }

  /**
   * Mark the column as `GENERATED ALWAYS AS (<expression>) [STORED]`.
   * The expression is a sumak `Expression` that references other
   * columns via `sql\`...\``. `stored: true` persists the computed
   * value (PG 12+, MySQL, MSSQL); omitting it yields a virtual
   * computed column on MySQL / MSSQL. SQLite rejects generated
   * columns without an explicit mode — the DDL printer surfaces the
   * engine's error rather than guessing.
   *
   * Generated columns are read-only at the DB level, so the typed layer
   * leaves them out of insert and update rows.
   */
  generatedAlwaysAs(
    expression: Expression<S> | Expression<NonNullable<S>>,
    options?: { stored?: boolean },
  ): ColumnBuilder<S, never, never, true, R> {
    const node = (expression as unknown as { node: ExpressionNode }).node
    const generated: GeneratedDef =
      options?.stored === undefined
        ? { expression: node }
        : { expression: node, stored: options.stored }
    return new ColumnBuilder(this._def.dataType, {
      ...this._def,
      isGenerated: true,
      generated,
    })
  }

  primaryKey(): ColumnBuilder<
    Exclude<S, null>,
    [D] extends [true] ? Exclude<I, null> : Exclude<I, null | undefined>,
    Exclude<U, null>,
    D,
    R
  > {
    return new ColumnBuilder(this._def.dataType, {
      ...this._def,
      isPrimaryKey: true,
      isNotNull: true,
    })
  }

  /**
   * Mark the column as `UNIQUE`. By default, PostgreSQL treats NULLs as
   * distinct — multiple rows may share NULL in a unique column. Pass
   * `{ nullsNotDistinct: true }` to opt into PG 15+ `UNIQUE NULLS NOT
   * DISTINCT`, which treats NULLs as equal (at most one row with NULL).
   *
   * The flag is only emitted on PG; MySQL, SQLite, and MSSQL throw
   * `UnsupportedDialectFeatureError` at print time.
   *
   * ```ts
   * import { text } from "sumak/schema"
   *
   * text().unique() // default: NULLs are distinct
   * text().unique({ nullsNotDistinct: true }) // at most one NULL row
   * ```
   */
  unique(opts?: { nullsNotDistinct?: boolean }): ColumnBuilder<S, I, U, D, R> {
    if (opts?.nullsNotDistinct) {
      return new ColumnBuilder(this._def.dataType, {
        ...this._def,
        isUnique: true,
        uniqueNullsNotDistinct: true,
      })
    }
    return new ColumnBuilder(this._def.dataType, { ...this._def, isUnique: true })
  }

  references<const T extends string, const C extends string>(
    table: T,
    column: C,
  ): ColumnBuilder<S, I, U, D, `${T}.${C}`> {
    return new ColumnBuilder(this._def.dataType, {
      ...this._def,
      references: { table, column },
    })
  }

  onDelete(action: ForeignKeyAction): ColumnBuilder<S, I, U, D, R> {
    if (!this._def.references) return this as any
    return new ColumnBuilder(this._def.dataType, {
      ...this._def,
      references: { ...this._def.references, onDelete: action },
    })
  }

  onUpdate(action: ForeignKeyAction): ColumnBuilder<S, I, U, D, R> {
    if (!this._def.references) return this as any
    return new ColumnBuilder(this._def.dataType, {
      ...this._def,
      references: { ...this._def.references, onUpdate: action },
    })
  }

  /**
   * Attach a CHECK constraint to this column.
   *
   * Two shapes:
   *
   * ```ts
   * import { sql } from "sumak"
   * import { integer } from "sumak/schema"
   *
   * integer().check(sql`age >= 0`) // Expression form
   * integer().check("age >= 0", { name: "ck_age" }) // raw SQL and an optional name
   * ```
   *
   * The constraint is emitted inline in `CREATE TABLE` and materialized
   * as an `ADD CONSTRAINT ... CHECK (...)` when diffed into an existing
   * schema. Expression-form values are preserved as AST nodes so they
   * retain parameters through the printer pipeline.
   */
  check(
    expr: Expression<boolean> | string,
    opts?: { name?: string },
  ): ColumnBuilder<S, I, U, D, R> {
    const check = normalizeCheck(expr, opts?.name)
    return new ColumnBuilder(this._def.dataType, { ...this._def, check })
  }

  /**
   * Attach a human-readable comment to this column. Surfaces as a
   * `COMMENT ON COLUMN "tbl"."col" IS '…'` statement on PG and as an
   * inline `COMMENT '…'` clause inside `CREATE TABLE` on MySQL. SQLite
   * and MSSQL refuse at print time — SQLite has no equivalent at all
   * and MSSQL uses the separate `sp_addextendedproperty` surface that
   * sumak doesn't bridge.
   *
   * ```ts
   * import { text } from "sumak/schema"
   *
   * const email = text().notNull().comment("Primary contact; case-folded on insert")
   * ```
   *
   * The comment string is escaped for safe embedding in the SQL
   * literal — embedded single quotes are doubled. The diff engine
   * treats comment changes as additive (no destructive flag) so adding
   * or editing a comment never trips the destructive-gate.
   */
  comment(text: string): ColumnBuilder<S, I, U, D, R> {
    return new ColumnBuilder(this._def.dataType, { ...this._def, comment: text })
  }

  /**
   * The name the database gives this column when it is not the key it is declared under. It wins
   * over the schema's `casing`.
   *
   * ```ts
   * import { text } from "sumak/schema"
   *
   * text().name("user_name")
   * ```
   */
  name(databaseName: string): ColumnBuilder<S, I, U, D, R> {
    return new ColumnBuilder(this._def.dataType, { ...this._def, name: databaseName })
  }
}

type ArrayDims = 1 | 2 | 3 | 4 | 5 | 6

type Nested<E, N extends number> = N extends 1
  ? E[]
  : N extends 2
    ? E[][]
    : N extends 3
      ? E[][][]
      : N extends 4
        ? E[][][][]
        : N extends 5
          ? E[][][][][]
          : E[][][][][][]

type ArrayOf<X, N extends number> =
  | Nested<Exclude<X, undefined>, N>
  | (null extends X ? null : never)
  | (undefined extends X ? undefined : never)

type Retype<X, V> = V | (null extends X ? null : never) | (undefined extends X ? undefined : never)

/** What a column factory returns: nullable, optional on insert and update until `.notNull()` or `.primaryKey()`. */
export type NullableColumn<T, I = T, U = I> = ColumnBuilder<
  T | null,
  I | null | undefined,
  U | null | undefined,
  false
>

function normalizeCheck(
  expr: Expression<boolean> | string,
  name: string | undefined,
): ColumnCheckDef {
  if (typeof expr === "string") {
    return name === undefined ? { sql: expr } : { name, sql: expr }
  }
  // Expression<boolean> — pull the AST node out so the printer resolves
  // it with proper dialect quoting and parameter binding at print time.
  const node = (expr as unknown as { node: ExpressionNode }).node
  // We still keep a best-effort raw `sql` around for introspection-style
  // round-tripping: empty string signals "use node only". The DDL emitter
  // will prefer the node when present.
  return name === undefined ? { sql: "", node } : { name, sql: "", node }
}

// Column factory functions

export function integer(): NullableColumn<number> {
  return new ColumnBuilder("integer")
}

/** Read as a `bigint`; `{ mode: "number" }` reads a `number` and throws past 2^53. */
export function bigint(): NullableColumn<bigint, bigint | number, bigint | number>
export function bigint(options: {
  mode: "bigint"
}): NullableColumn<bigint, bigint | number, bigint | number>
export function bigint(options: {
  mode: "number"
}): NullableColumn<number, bigint | number, bigint | number>
export function bigint(options?: { mode: "bigint" | "number" }): NullableColumn<any, any, any> {
  return new ColumnBuilder("bigint", {
    codec: options?.mode === "number" ? bigintNumberCodec : bigintCodec,
  })
}

export function smallint(): NullableColumn<number> {
  return new ColumnBuilder("smallint")
}

export function serial(): ColumnBuilder<number, number | undefined, number, true> {
  return new ColumnBuilder("serial", { hasDefault: true, isNotNull: true })
}

export function bigserial(): ColumnBuilder<bigint, bigint | undefined, bigint, true> {
  return new ColumnBuilder("bigserial", { hasDefault: true, isNotNull: true, codec: bigintCodec })
}

export function text(): NullableColumn<string> {
  return new ColumnBuilder("text")
}

export function varchar(length?: number): NullableColumn<string> {
  return new ColumnBuilder(length ? `varchar(${length})` : "varchar")
}

export function char(length?: number): NullableColumn<string> {
  return new ColumnBuilder(length ? `char(${length})` : "char")
}

export function boolean(): NullableColumn<boolean> {
  return new ColumnBuilder("boolean", { codec: booleanCodec })
}

export function timestamp(): NullableColumn<Date, Date | string, Date | string> {
  return new ColumnBuilder("timestamp", { codec: timestampCodec })
}

export function timestamptz(): NullableColumn<Date, Date | string, Date | string> {
  return new ColumnBuilder("timestamptz", { codec: timestamptzCodec })
}

/** A calendar date as `"YYYY-MM-DD"`; a `Date` written to it becomes its UTC date. */
export function date(): NullableColumn<string, string | Date, string | Date> {
  return new ColumnBuilder("date", { codec: dateCodec })
}

export function time(): NullableColumn<string> {
  return new ColumnBuilder("time", { codec: timeCodec })
}

export function uuid(): NullableColumn<string> {
  return new ColumnBuilder("uuid", { codec: uuidCodec })
}

export function json<T = unknown>(): NullableColumn<T> {
  return new ColumnBuilder("json", { codec: jsonCodec })
}

export function jsonb<T = unknown>(): NullableColumn<T> {
  return new ColumnBuilder("jsonb", { codec: jsonCodec })
}

/** Read as a `string`, which keeps every digit; `{ mode: "number" }` reads a `number`. */
export function numeric(
  precision?: number,
  scale?: number,
): NullableColumn<string, string | number, string | number>
export function numeric(options: {
  mode: "string"
}): NullableColumn<string, string | number, string | number>
export function numeric(options: {
  mode: "number"
}): NullableColumn<number, string | number, string | number>
export function numeric(
  precisionOrOptions?: number | { mode: "string" | "number" },
  scale?: number,
): NullableColumn<any, any, any> {
  const options = typeof precisionOrOptions === "object" ? precisionOrOptions : undefined
  const precision = typeof precisionOrOptions === "number" ? precisionOrOptions : undefined
  const dt =
    precision != null
      ? scale != null
        ? `numeric(${precision},${scale})`
        : `numeric(${precision})`
      : "numeric"
  return new ColumnBuilder(dt, {
    codec: options?.mode === "number" ? numericNumberCodec : numericCodec(scale),
  })
}

export function real(): NullableColumn<number> {
  return new ColumnBuilder("real")
}

export function doublePrecision(): NullableColumn<number> {
  return new ColumnBuilder("double precision")
}

export function bytea(): NullableColumn<Uint8Array> {
  return new ColumnBuilder("bytea")
}

export function enumType<T extends string>(...values: [T, ...T[]]): NullableColumn<T> {
  const escaped = values.map((v) => quoteStringLiteral(v, "mysql")).join(",")
  return new ColumnBuilder(`enum(${escaped})`)
}

export function interval(): NullableColumn<string> {
  return new ColumnBuilder("interval")
}

/** A database type name for every dialect, or one per dialect. */
export type DbType = string | Partial<Record<SQLDialect, string>>

const DIALECTS: readonly SQLDialect[] = ["pg", "mysql", "sqlite", "mssql"]

function dialectTypesOf(type: DbType): Partial<Record<SQLDialect, string>> {
  if (typeof type === "string") {
    if (type.trim() === "") throw new InvalidSchemaError("customType: dataType is empty")
    return Object.fromEntries(DIALECTS.map((d) => [d, type]))
  }
  const entries = Object.entries(type).filter(([, v]) => v !== undefined)
  if (entries.length === 0) throw new InvalidSchemaError("customType: dataType names no dialect")
  for (const [dialect, name] of entries) {
    if (
      !DIALECTS.includes(dialect as SQLDialect) ||
      typeof name !== "string" ||
      name.trim() === ""
    ) {
      throw new InvalidSchemaError(`customType: dataType has no type name for "${dialect}"`)
    }
  }
  return Object.fromEntries(entries)
}

/**
 * A column factory for a type the built-in factories do not have. A string `dataType` is used on
 * every dialect; a record is used per dialect, and printing DDL for a dialect it lacks throws
 * `UnsupportedDialectFeatureError`. Queries on the column compile on every dialect.
 *
 * ```ts
 * import { customType } from "sumak"
 *
 * const citext = customType<{ data: string }>({ dataType: { pg: "citext", mysql: "varchar(255)" } })
 * const email = citext().notNull()
 * ```
 */
export function customType<D extends { data: unknown; config?: unknown }>(spec: {
  dataType: DbType | ((config: D["config"]) => DbType)
  codec?: Codec<D["data"]>
}): D extends { config: infer C }
  ? (config: C) => NullableColumn<D["data"]>
  : () => NullableColumn<D["data"]> {
  if (spec === null || typeof spec !== "object" || spec.dataType === undefined) {
    throw new InvalidSchemaError("customType: dataType is required")
  }
  for (const key of Object.keys(spec)) {
    if (key !== "dataType" && key !== "codec") {
      throw new InvalidSchemaError(
        `customType: unknown option "${key}"; it takes dataType and codec`,
      )
    }
  }
  const build = (config?: unknown): NullableColumn<D["data"]> => {
    const type =
      typeof spec.dataType === "function" ? spec.dataType(config as D["config"]) : spec.dataType
    const dialectTypes = dialectTypesOf(type)
    const name = dialectTypes.pg ?? Object.values(dialectTypes)[0]!
    return new ColumnBuilder(name, {
      dialectTypes,
      ...(spec.codec === undefined ? {} : { codec: spec.codec as Codec }),
    }) as NullableColumn<D["data"]>
  }
  if (typeof spec.dataType !== "function") dialectTypesOf(spec.dataType)
  return build as any
}
