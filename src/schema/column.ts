import type { ColumnCollation, Deferrable, ForeignKeyAction } from "../ast/ddl-nodes.ts"
import type { ExpressionNode } from "../ast/nodes.ts"
import type { Expression } from "../ast/typed-expression.ts"
import { InvalidSchemaError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import { isTextType } from "../utils/collation.ts"
import { quote } from "../utils/quote.ts"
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

/**
 * Creation parameters of an identity column. PostgreSQL prints all of them; SQL Server takes
 * `startWith` and `incrementBy` only. They are not compared by the migration diff.
 */
export interface IdentityOptions {
  readonly startWith?: number | bigint
  readonly incrementBy?: number | bigint
  /** PostgreSQL only. */
  readonly minValue?: number | bigint
  /** PostgreSQL only. */
  readonly maxValue?: number | bigint
  /** PostgreSQL only. */
  readonly cache?: number
  /** PostgreSQL only. */
  readonly cycle?: boolean
}

/** `GENERATED { ALWAYS | BY DEFAULT } AS IDENTITY`: the database numbers the rows. */
export interface IdentityDef {
  readonly kind: "always" | "byDefault"
  readonly options: IdentityOptions
}

export interface ColumnDef {
  readonly dataType: string
  /** Set by `customType`: the type per dialect. A dialect without an entry is refused when DDL is printed. */
  readonly dialectTypes?: Partial<Record<SQLDialect, string>>
  /** Set by `.collate()`. */
  readonly collation?: ColumnCollation
  /** On a column read from a live database: the collation it has and the schema does not declare. */
  readonly keptCollation?: string
  /** Set by `.onUpdateNow()`. */
  readonly onUpdateNow?: boolean
  /** On a column read from a live database: it has ON UPDATE CURRENT_TIMESTAMP and the schema does not say so. */
  readonly keptOnUpdateNow?: boolean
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
  /** Set by `.unique({ deferrable })`; PostgreSQL only. */
  readonly uniqueDeferrable?: Deferrable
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
  readonly identity?: IdentityDef
  /** Set by `$defaultFn`: the application supplies the value of an insert row that lacks the column. */
  readonly defaultFn?: () => unknown
  /** Set by `$onUpdate`: the application appends the value to every update that does not set the column. */
  readonly onUpdateFn?: () => unknown
  readonly check?: ColumnCheckDef
  readonly references?: {
    table: string
    column: string
    onDelete?: ForeignKeyAction
    onUpdate?: ForeignKeyAction
    deferrable?: Deferrable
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
  /** Set by `.array()` on a `.notNull()` column: no element is `null`. */
  readonly elementNotNull?: boolean
  /** Set by `.oneOf()` and, for a `namedEnum` column, by `defineSchema`: the values a text column may hold. */
  readonly oneOf?: readonly string[]
  /** Set by `.sensitive()`: no log or span of sumak prints a value bound against the column. */
  readonly sensitive?: boolean
}

export class ColumnBuilder<
  S,
  I = S,
  U = I,
  D extends boolean = boolean,
  R extends string = never,
  A extends boolean = boolean,
> {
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
  /** `true` for `generatedAlwaysAsIdentity()`; `overridingSystemValue()` widens an insert by these columns. */
  declare readonly __always: A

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
   * import { text } from "sumak"
   *
   * type UserId = string & { readonly __brand: "UserId" }
   * text().$type<UserId>()
   * ```
   */
  $type<V extends NonNullable<S>>(): ColumnBuilder<
    Retype<S, V>,
    Retype<I, V>,
    Retype<U, V>,
    D,
    R,
    A
  > {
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
   * import { integer, text } from "sumak"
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
    if (this._def.oneOf !== undefined) {
      throw new InvalidSchemaError("array(): a oneOf column cannot be an array")
    }
    if (this._def.arrayDims !== undefined) {
      throw new InvalidSchemaError(
        `array(): the column is already an array of ${this._def.arrayDims} dimension(s); pass the dimensions to one call`,
      )
    }
    if (/^(big|small)?serial$/.test(dataType.trim())) {
      throw new InvalidSchemaError(`array(): ${dataType} cannot be an array`)
    }
    if (this._def.identity !== undefined) {
      throw new InvalidSchemaError("array(): an identity column cannot be an array")
    }
    const suffix = "[]".repeat(dims)
    return new ColumnBuilder(`${dataType}${suffix}`, {
      ...this._def,
      dataType: `${dataType}${suffix}`,
      arrayDims: dims,
      ...(this._def.isNotNull ? { elementNotNull: true } : {}),
      codec: arrayCodec(codec, dims, dialectTypes?.pg ?? dataType),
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
    R,
    A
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
   * import { boolean, timestamp, uuid } from "sumak"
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
  ): ColumnBuilder<S, I | undefined, U, true, R, A> {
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
  ): ColumnBuilder<S, never, never, true, R, A> {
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

  /**
   * The database numbers the rows: `GENERATED ALWAYS AS IDENTITY` on PostgreSQL, `IDENTITY(seed,
   * increment)` on SQL Server. The column is NOT NULL, is absent from insert and update rows
   * (`overridingSystemValue()` lets an insert write it), and is not a primary key by itself.
   * MySQL and SQLite refuse it when DDL is printed: use `serial()` there.
   *
   * ```ts
   * import { integer } from "sumak"
   *
   * integer().generatedAlwaysAsIdentity({ startWith: 1000 })
   * // pg: integer GENERATED ALWAYS AS IDENTITY (START WITH 1000)
   * ```
   */
  generatedAlwaysAsIdentity(
    this: IdentityHost,
    options?: IdentityOptions,
  ): ColumnBuilder<Exclude<S, null>, never, never, true, R, true> {
    const self = this as unknown as ColumnBuilder<S, I, U, D, R, A>
    return new ColumnBuilder(self._def.dataType, withIdentity(self._def, "always", options)) as any
  }

  /**
   * Like `generatedAlwaysAsIdentity()`, but an insert may give the value and an update may change
   * it. PostgreSQL only: SQL Server refuses it when DDL is printed.
   *
   * ```ts
   * import { integer } from "sumak"
   *
   * integer().generatedByDefaultAsIdentity()
   * // pg: integer GENERATED BY DEFAULT AS IDENTITY
   * ```
   */
  generatedByDefaultAsIdentity(
    this: IdentityHost,
    options?: IdentityOptions,
  ): ColumnBuilder<Exclude<S, null>, Exclude<I, null> | undefined, Exclude<U, null>, true, R, A> {
    const self = this as unknown as ColumnBuilder<S, I, U, D, R, A>
    return new ColumnBuilder(
      self._def.dataType,
      withIdentity(self._def, "byDefault", options),
    ) as any
  }

  /**
   * The application supplies the value of an insert row that lacks the column: `fn` runs once
   * per row each time the statement is compiled, never when the builder is made. An explicit
   * value, `null` included, wins. In a compiled query it runs at every call.
   *
   * ```ts
   * import { uuid } from "sumak"
   *
   * uuid().notNull().$defaultFn(() => crypto.randomUUID())
   * ```
   */
  $defaultFn(fn: () => Exclude<I, undefined>): ColumnBuilder<S, I | undefined, U, true, R, A> {
    if (typeof fn !== "function") throw new InvalidSchemaError("$defaultFn: takes a function")
    return new ColumnBuilder(this._def.dataType, { ...this._def, defaultFn: fn }) as any
  }

  /**
   * The application appends `column = fn()` to every UPDATE, upsert update and MERGE update that
   * does not set the column. Nothing changes in the DDL.
   *
   * ```ts
   * import { timestamp } from "sumak"
   *
   * timestamp().$onUpdate(() => new Date())
   * ```
   */
  $onUpdate(fn: () => Exclude<U, undefined>): ColumnBuilder<S, I, U, D, R, A> {
    if (typeof fn !== "function") throw new InvalidSchemaError("$onUpdate: takes a function")
    return new ColumnBuilder(this._def.dataType, { ...this._def, onUpdateFn: fn })
  }

  /**
   * The database sets the column to the current time in every UPDATE that changes the row and does not
   * set the column: `ON UPDATE CURRENT_TIMESTAMP`, with the precision of the column. MySQL and MariaDB
   * only, on a timestamp or datetime column; printing DDL for another database throws
   * `UnsupportedDialectFeatureError`. `$onUpdate()` does it in the application, on every database.
   *
   * Without a call a migration leaves a live column as it is; `.onUpdateNow(false)` takes it off.
   *
   * ```ts
   * import { sql, timestamp } from "sumak"
   *
   * timestamp().notNull().defaultTo(sql\`CURRENT_TIMESTAMP\`).onUpdateNow()
   * // mysql: datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
   * ```
   */
  onUpdateNow(on = true): ColumnBuilder<S, I, U, D, R, A> {
    const def = this._def
    const type = def.dialectTypes === undefined ? def.dataType : def.dialectTypes.mysql
    if (type === undefined || !/^(?:timestamp(?:tz)?|datetime)(?:\(\d\))?$/i.test(type)) {
      throw new InvalidSchemaError(
        `onUpdateNow(): the column is ${type ?? def.dataType}; only a timestamp or datetime column of MySQL has it`,
      )
    }
    return new ColumnBuilder(def.dataType, { ...def, onUpdateNow: on })
  }

  /**
   * Hides the values of this column in everything sumak writes: `log`, `debugLogger` and
   * OpenTelemetry spans print `<redacted>`, also with `params: "show"`. With one sensitive column
   * in the schema, a value that is not tied to a column that is not sensitive is hidden too: one in
   * raw SQL, in a function call or in `limit()`. SQL, DDL and types do not change, and `onQuery`
   * still gets the raw values, with their positions in `event.sensitiveParams`.
   *
   * ```ts
   * import { text } from "sumak"
   *
   * text().notNull().sensitive()
   * ```
   */
  sensitive(): ColumnBuilder<S, I, U, D, R, A> {
    return new ColumnBuilder(this._def.dataType, { ...this._def, sensitive: true })
  }

  primaryKey(): ColumnBuilder<
    Exclude<S, null>,
    [D] extends [true] ? Exclude<I, null> : Exclude<I, null | undefined>,
    Exclude<U, null>,
    D,
    R,
    A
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
   * import { text } from "sumak"
   *
   * text().unique() // default: NULLs are distinct
   * text().unique({ nullsNotDistinct: true }) // at most one NULL row
   * ```
   *
   * `deferrable` is PostgreSQL only too: `{ deferrable: { initiallyDeferred: true } }` checks the
   * column at commit, so two rows can swap their values. PostgreSQL refuses such a constraint as the
   * target of `onConflict` and of a foreign key.
   */
  unique(opts?: {
    nullsNotDistinct?: boolean
    deferrable?: Deferrable
  }): ColumnBuilder<S, I, U, D, R, A> {
    return new ColumnBuilder(this._def.dataType, {
      ...this._def,
      isUnique: true,
      ...(opts?.nullsNotDistinct ? { uniqueNullsNotDistinct: true } : {}),
      ...(opts?.deferrable === undefined ? {} : { uniqueDeferrable: opts.deferrable }),
    })
  }

  references<const T extends string, const C extends string>(
    table: T,
    column: C,
  ): ColumnBuilder<S, I, U, D, `${T}.${C}`, A> {
    return new ColumnBuilder(this._def.dataType, {
      ...this._def,
      references: { table, column },
    })
  }

  onDelete(action: ForeignKeyAction): ColumnBuilder<S, I, U, D, R, A> {
    if (!this._def.references) return this as any
    return new ColumnBuilder(this._def.dataType, {
      ...this._def,
      references: { ...this._def.references, onDelete: action },
    })
  }

  onUpdate(action: ForeignKeyAction): ColumnBuilder<S, I, U, D, R, A> {
    if (!this._def.references) return this as any
    return new ColumnBuilder(this._def.dataType, {
      ...this._def,
      references: { ...this._def.references, onUpdate: action },
    })
  }

  /**
   * The foreign key of `.references()` can be checked at commit instead of after each statement:
   * `DEFERRABLE`, and with `initiallyDeferred` `DEFERRABLE INITIALLY DEFERRED`. Two rows that point
   * at each other can then be inserted in one transaction. PostgreSQL and SQLite; the other databases
   * refuse it when DDL is printed. On SQLite a key without `initiallyDeferred` is still checked after
   * each statement, unless `PRAGMA defer_foreign_keys` is on.
   *
   * `.deferrable(false)` says that the key is not deferrable. Without a call, a migration leaves the
   * deferral a live key has as it is.
   *
   * ```ts
   * import { integer } from "sumak"
   *
   * integer().references("nodes", "id").deferrable({ initiallyDeferred: true })
   * // pg: integer REFERENCES "nodes"("id") DEFERRABLE INITIALLY DEFERRED
   * ```
   */
  deferrable(
    options: false | { readonly initiallyDeferred?: boolean } = {},
  ): ColumnBuilder<S, I, U, D, R, A> {
    if (!this._def.references) {
      throw new InvalidSchemaError(
        "deferrable(): the column has no foreign key; call it after .references(), or use .unique({ deferrable: true }) for the unique constraint",
      )
    }
    return new ColumnBuilder(this._def.dataType, {
      ...this._def,
      references: { ...this._def.references, deferrable: options },
    })
  }

  /**
   * Attach a CHECK constraint to this column.
   *
   * Two shapes:
   *
   * ```ts
   * import { sql } from "sumak"
   * import { integer } from "sumak"
   *
   * integer().check(sql`age >= 0`) // Expression form
   * integer().check("age >= 0", { name: "ck_age" }) // raw SQL and an optional name
   * ```
   *
   * Without a name the constraint is `<table>_<column>_check`; SQLite leaves it unnamed.
   * The constraint is emitted inline in `CREATE TABLE` and materialized
   * as an `ADD CONSTRAINT ... CHECK (...)` when diffed into an existing
   * schema. Expression-form values are preserved as AST nodes so they
   * retain parameters through the printer pipeline.
   */
  check(
    expr: Expression<boolean> | string,
    opts?: { name?: string },
  ): ColumnBuilder<S, I, U, D, R, A> {
    if (this._def.oneOf !== undefined) {
      throw new InvalidSchemaError(
        "check(): a oneOf column already has its CHECK; put another one in the table constraints",
      )
    }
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
   * import { text } from "sumak"
   *
   * const email = text().notNull().comment("Primary contact; case-folded on insert")
   * ```
   *
   * The comment string is escaped for safe embedding in the SQL
   * literal — embedded single quotes are doubled. The diff engine
   * treats comment changes as additive (no destructive flag) so adding
   * or editing a comment never trips the destructive-gate.
   */
  comment(text: string): ColumnBuilder<S, I, U, D, R, A> {
    return new ColumnBuilder(this._def.dataType, { ...this._def, comment: text })
  }

  /**
   * Narrows the column to these text values. PostgreSQL, SQLite and SQL Server print a CHECK named
   * `<table>_<column>_check`, MySQL an `ENUM`. MySQL in non-strict `sql_mode` stores `''` for a
   * value outside the list; the other databases refuse it. `namedEnum` stays the PostgreSQL type.
   *
   * ```ts
   * import { text } from "sumak"
   *
   * text().notNull().oneOf(["draft", "published"]) // "draft" | "published"
   * ```
   */
  oneOf<const V extends readonly [string, ...string[]]>(
    this: ColumnBuilder<string | null, any, any, any, R>,
    values: V,
  ): ColumnBuilder<Retype<S, V[number]>, Retype<I, V[number]>, Retype<U, V[number]>, D, R> {
    const def = this._def
    if (
      !/^(?:text|(?:var)?char(?:\(\d+\))?)$/.test(def.dataType) ||
      def.dialectTypes !== undefined
    ) {
      throw new InvalidSchemaError(
        `oneOf(): the column is ${def.dataType}; only text, varchar and char take a list of values`,
      )
    }
    if (def.enumName !== undefined || def.check !== undefined || def.oneOf !== undefined) {
      throw new InvalidSchemaError(
        "oneOf(): the column already has a list of values or a CHECK; a column has one",
      )
    }
    checkOneOfValues(values)
    return new ColumnBuilder(def.dataType, { ...def, oneOf: Object.freeze([...values]) }) as any
  }

  /**
   * The collation of a text column: how its values compare and sort, in every query and index. One
   * name is used on every database; a record names one for each, and printing DDL for a database it
   * lacks throws `UnsupportedDialectFeatureError`. A collation of a single query is
   * `Expression.collate()`.
   *
   * Without a call the column has the default of the database, and a migration leaves the collation a
   * live column has as it is. To go back to the default, name it: `"default"` on PostgreSQL,
   * `"BINARY"` on SQLite.
   *
   * ```ts
   * import { text, varchar } from "sumak"
   *
   * text().notNull().collate("NOCASE") // sqlite: text COLLATE "NOCASE" NOT NULL
   * varchar(255).collate({ pg: "und-x-icu", mysql: "utf8mb4_bin" })
   * // pg: varchar(255) COLLATE "und-x-icu", mysql: varchar(255) COLLATE utf8mb4_bin
   * ```
   */
  collate(
    this: ColumnBuilder<string | null, any, any, any, any, any>,
    collation: string | Readonly<Partial<Record<SQLDialect, string>>>,
  ): ColumnBuilder<S, I, U, D, R, A> {
    const def = this._def
    if (
      def.enumName !== undefined ||
      (def.dialectTypes === undefined && !isTextType(def.dataType))
    ) {
      throw new InvalidSchemaError(
        `collate(): the column is ${def.enumName ?? def.dataType}; only a text column has a collation`,
      )
    }
    const names = typeof collation === "string" ? [collation] : Object.values(collation ?? {})
    if (names.length === 0 || names.some((n) => typeof n !== "string" || n === "")) {
      throw new InvalidSchemaError(
        "collate(): takes the name of a collation, or one for a database",
      )
    }
    return new ColumnBuilder(def.dataType, {
      ...def,
      collation: typeof collation === "string" ? collation : Object.freeze({ ...collation }),
    }) as any
  }

  /**
   * The name the database gives this column when it is not the key it is declared under. It wins
   * over the schema's `casing`.
   *
   * ```ts
   * import { text } from "sumak"
   *
   * text().name("user_name")
   * ```
   */
  name(databaseName: string): ColumnBuilder<S, I, U, D, R, A> {
    return new ColumnBuilder(this._def.dataType, { ...this._def, name: databaseName })
  }
}

type ArrayDims = 1 | 2 | 3 | 4 | 5 | 6

/** The most values a MySQL ENUM holds. */
const MAX_ONE_OF = 65535

/** @internal */
export function checkOneOfValues(values: readonly unknown[]): void {
  if (!Array.isArray(values) || values.length === 0) {
    throw new InvalidSchemaError("oneOf(): the list of values is empty")
  }
  if (values.length > MAX_ONE_OF) {
    throw new InvalidSchemaError(
      `oneOf(): ${values.length} values; a list holds at most ${MAX_ONE_OF}`,
    )
  }
  for (const value of values) {
    if (typeof value !== "string" || value.includes("\0")) {
      throw new InvalidSchemaError("oneOf(): every value is a string without a NUL character")
    }
  }
  if (new Set(values).size !== values.length) {
    throw new InvalidSchemaError("oneOf(): the list of values has a duplicate")
  }
}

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

/** The integer builders, which are the ones that can be identity columns. */
type IdentityHost = ColumnBuilder<number | bigint | null, any, any, any, never, any>

const IDENTITY_TYPES: readonly string[] = ["smallint", "integer", "bigint"]
const IDENTITY_KEYS = ["startWith", "incrementBy", "minValue", "maxValue", "cache", "cycle"]

function whole(value: unknown): value is number | bigint {
  return typeof value === "bigint" || (typeof value === "number" && Number.isSafeInteger(value))
}

function withIdentity(
  def: ColumnDef,
  kind: IdentityDef["kind"],
  options: IdentityOptions | undefined,
): ColumnDef {
  const method = kind === "always" ? "generatedAlwaysAsIdentity" : "generatedByDefaultAsIdentity"
  if (!IDENTITY_TYPES.includes(def.dataType)) {
    throw new InvalidSchemaError(
      `${method}: an identity column is a smallint, integer or bigint, not "${def.dataType}"`,
    )
  }
  if (options !== undefined && (typeof options !== "object" || options === null)) {
    throw new InvalidSchemaError(`${method}: the options are an object`)
  }
  const given = options ?? {}
  for (const key of Object.keys(given)) {
    if (!IDENTITY_KEYS.includes(key)) {
      throw new InvalidSchemaError(
        `${method}: unknown option ${quote(key)}; it takes ${IDENTITY_KEYS.join(", ")}`,
      )
    }
  }
  for (const key of ["startWith", "incrementBy", "minValue", "maxValue"] as const) {
    const value = given[key]
    if (value !== undefined && !whole(value)) {
      throw new InvalidSchemaError(`${method}: ${key} is a safe integer or a bigint`)
    }
  }
  if (given.incrementBy !== undefined && BigInt(given.incrementBy) === 0n) {
    throw new InvalidSchemaError(`${method}: incrementBy cannot be 0`)
  }
  if (given.cache !== undefined && (!Number.isSafeInteger(given.cache) || given.cache < 1)) {
    throw new InvalidSchemaError(`${method}: cache is a positive safe integer`)
  }
  if (given.cycle !== undefined && typeof given.cycle !== "boolean") {
    throw new InvalidSchemaError(`${method}: cycle is a boolean`)
  }
  const next: ColumnDef = { ...def, isNotNull: true, identity: { kind, options: { ...given } } }
  assertWriteDefaults(next, "the column")
  return next
}

/** Refuses the column definitions that cannot all be true at once: identity, defaults and generated values. */
export function assertWriteDefaults(def: ColumnDef, where: string): void {
  const written = def.defaultFn !== undefined ? "$defaultFn()" : "$onUpdate()"
  if (
    (def.defaultFn !== undefined || def.onUpdateFn !== undefined) &&
    (def.isGenerated || def.identity?.kind === "always")
  ) {
    throw new InvalidSchemaError(
      `${where} is generated by the database and cannot be written, so ${written} cannot set it`,
    )
  }
  if (def.onUpdateNow === true && def.isGenerated) {
    throw new InvalidSchemaError(
      `${where} is generated by the database, so onUpdateNow() cannot set it`,
    )
  }
  if (def.identity === undefined) return
  const clash = def.hasDefault
    ? ".defaultTo()"
    : def.isGenerated
      ? "generatedAlwaysAs()"
      : undefined
  if (clash !== undefined) {
    throw new InvalidSchemaError(`${where} is an identity column and cannot also use ${clash}`)
  }
}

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

/** The same as `text().oneOf(values)`. */
export function enumType<T extends string>(...values: [T, ...T[]]): NullableColumn<T> {
  return text().oneOf(values) as unknown as NullableColumn<T>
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
        `customType: unknown option ${quote(key)}; it takes dataType and codec`,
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
