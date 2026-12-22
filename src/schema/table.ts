import type { Deferrable, ForeignKeyAction } from "../ast/ddl-nodes.ts"
import type { ExpressionNode } from "../ast/nodes.ts"
import type { Expression } from "../ast/typed-expression.ts"
import type { Problem } from "../problem.ts"
import type { ColumnBuilder } from "./column.ts"
import type { ColumnType } from "./types.ts"

// ── Table-level constraint DSL ────────────────────────────────────────

/**
 * Composite primary key. Either a bare list of columns (auto-named by
 * the DB engine) or an object with an explicit name for predictable
 * migrations across deployments.
 *
 * @experimental
 */
export type PrimaryKeyDef = readonly string[] | { name?: string; columns: readonly string[] }

/**
 * Composite unique constraint — same shape as {@link PrimaryKeyDef},
 * plus an optional `nullsNotDistinct` flag for PG 15+
 * `UNIQUE NULLS NOT DISTINCT`. When set, NULLs in the constrained
 * columns are treated as equal for uniqueness (default: distinct).
 * Only PG supports the modifier; the DDL printer throws
 * `UnsupportedDialectFeatureError` on MySQL/SQLite/MSSQL when the flag
 * is on. `deferrable` is PostgreSQL only as well: `true` is `DEFERRABLE`,
 * `{ initiallyDeferred: true }` checks the constraint at commit.
 *
 * @experimental
 */
export type UniqueDef =
  | readonly string[]
  | {
      name?: string
      columns: readonly string[]
      nullsNotDistinct?: boolean
      deferrable?: Deferrable
    }

/**
 * Table-level CHECK constraint. The expression is either a raw SQL
 * fragment (schema-author controlled — never user input) or a sumak
 * {@link Expression} whose AST node is preserved so the printer applies
 * dialect-correct quoting and parameter binding.
 *
 * @experimental
 */
export interface CheckDef {
  readonly name?: string
  readonly expression: Expression<boolean> | string
}

/**
 * Named / composite foreign key declared at the table level. The
 * column-level `.references()` short form is unchanged; this is for the
 * cases it can't express (named constraint, multi-column FK).
 *
 * @experimental
 */
export interface ForeignKeyDef {
  readonly name?: string
  readonly columns: readonly string[]
  readonly references: { readonly table: string; readonly columns: readonly string[] }
  readonly onDelete?: ForeignKeyAction
  readonly onUpdate?: ForeignKeyAction
  /**
   * PostgreSQL and SQLite: `true` is `DEFERRABLE`, `{ initiallyDeferred: true }` checks the key at
   * commit, `false` never defers it. Without it, a migration leaves the deferral of a live key alone.
   */
  readonly deferrable?: Deferrable
}

/**
 * Single element of an {@link ExcludeDef} — a column name or expression
 * paired with the SQL operator that must NOT hold between the row's
 * value and any other row's value. `expr` is either a raw column name
 * (passed through `quoteIdentifier` at print time) or a sumak
 * {@link Expression} whose AST node is preserved. `operator` is the
 * literal SQL operator token (`=`, `<`, `>`, `&&`, `<>`, etc.) and is
 * validated for safety before splicing into emitted DDL.
 *
 * @experimental
 */
export interface ExcludeElementDef {
  readonly expr: string | Expression<unknown>
  readonly operator: string
}

/**
 * PG `EXCLUDE` table constraint — a generalisation of UNIQUE where
 * each element specifies its own commutative operator. The flagship
 * use case is range-overlap exclusion for booking systems:
 *
 * ```ts
 * import { defineTable, integer, text } from "sumak"
 *
 * defineTable(
 *   "bookings",
 *   { room: integer().notNull(), during: text().notNull() },
 *   {
 *     constraints: {
 *       excludes: [
 *         {
 *           method: "gist",
 *           elements: [
 *             { expr: "room", operator: "=" },
 *             { expr: "during", operator: "&&" },
 *           ],
 *         },
 *       ],
 *     },
 *   },
 * )
 * ```
 *
 * `method` defaults to `gist` at the printer (the only access method
 * that supports the range-overlap operator). `where` is the same
 * partial-predicate shape as on partial indexes — handy for "at most
 * one active row per priority" patterns. PG only; the DDL printer
 * throws `UnsupportedDialectFeatureError` on MySQL / SQLite / MSSQL.
 *
 * @experimental
 */
export interface ExcludeDef {
  readonly name?: string
  readonly method?: string
  readonly elements: ReadonlyArray<ExcludeElementDef>
  readonly where?: Expression<boolean> | string
}

export interface TableConstraints {
  readonly primaryKey?: PrimaryKeyDef
  readonly uniques?: readonly UniqueDef[]
  readonly checks?: readonly CheckDef[]
  readonly foreignKeys?: readonly ForeignKeyDef[]
  /**
   * PG `EXCLUDE` constraints. Refused on MySQL / SQLite / MSSQL at
   * print time via the `EXCLUDE_CONSTRAINTS` feature flag.
   */
  readonly excludes?: readonly ExcludeDef[]
}

/**
 * A single column (ASC by default) or `{ column, direction }` in a
 * table index definition. Mirrors {@link CreateIndexNode.columns}.
 *
 * @experimental
 */
export type IndexColumn = string | IndexColumnDef

/**
 * One entry of an index: a column key or an expression (exactly one),
 * with the options the dialect supports. An option the dialect lacks
 * throws `UnsupportedDialectFeatureError` when the index is printed.
 *
 * @experimental
 */
export interface IndexColumnDef {
  readonly column?: string
  /** Printed in parentheses. Raw text is `sql.unsafe`; its column names are not mapped. */
  readonly expression?: Expression<unknown>
  readonly direction?: "ASC" | "DESC" | "asc" | "desc"
  /** PostgreSQL. */
  readonly nulls?: "first" | "last"
  /** PostgreSQL; a qualified identifier. */
  readonly opclass?: string
  /** PostgreSQL and SQLite; a qualified identifier. */
  readonly collate?: string
  /** MySQL: `col(length)`. */
  readonly prefix?: number
}

/**
 * Named index attached to a table. The index lives in the schema
 * object (not on any individual column) so it round-trips through the
 * migration diff with a stable name and the diff engine can match
 * before/after.
 *
 * - `unique` flips the index to `CREATE UNIQUE INDEX`.
 * - `using` picks a method (`btree`, `gin`, `hash`, …; mostly PG-only).
 * - `where` is a **partial index** predicate emitted as `CREATE INDEX
 *   … WHERE <expr>`. Accepts either raw SQL (schema-author controlled,
 *   never user input) or a sumak `Expression<boolean>`, mirroring
 *   {@link CheckDef.expression}. PG and SQLite (3.8+) support partial
 *   indexes; the DDL printer throws `UnsupportedDialectFeatureError`
 *   on MySQL/MSSQL. The predicate is part of the index's identity —
 *   the diff engine treats a change to `where` as drop + recreate.
 *
 * @experimental
 */
export interface IndexDef {
  readonly name: string
  readonly columns: readonly IndexColumn[]
  /** Columns stored in the index but not searched: PostgreSQL and SQL Server. */
  readonly include?: readonly string[]
  readonly unique?: boolean
  /** The method: PostgreSQL `btree`, `gin`, ...; MySQL `BTREE` or `HASH`. */
  readonly using?: string
  /** PostgreSQL storage parameters, `WITH (fillfactor = 70)`. */
  readonly with?: Readonly<Record<string, string | number | boolean>>
  readonly where?: Expression<boolean> | string
  /**
   * PostgreSQL only: a migration builds and drops the index with `CONCURRENTLY`, so writes to the
   * table go on. Other dialects ignore it, and so does an index created together with its table or
   * one on a partitioned table. Setting it on an index that exists changes nothing. See
   * `concurrentIndexes` of `planMigration` for every index.
   *
   * ```ts
   * import { defineTable, serial, text } from "sumak"
   *
   * defineTable("users", { id: serial().primaryKey(), email: text() }, {
   *   indexes: [{ name: "users_email_idx", columns: ["email"], concurrently: true }],
   * })
   * ```
   */
  readonly concurrently?: boolean
}

/**
 * One value of a partition bound. In `from` and `to`, `null` is the open end of that side;
 * `{ value }` writes `MINVALUE` or `MAXVALUE` where the other one stands by default.
 */
export type PartitionValue =
  | string
  | number
  | bigint
  | boolean
  | Date
  | null
  | { readonly value: "MINVALUE" | "MAXVALUE" }

/** The strategy and the columns a table is partitioned by. */
export type PartitionBy =
  | { readonly range: readonly string[] }
  | { readonly list: readonly string[] }
  | { readonly hash: readonly string[] }

/** `from` is in the partition, `to` is not. A side that is left out is open. */
export interface RangePartition {
  readonly from?: PartitionValue | readonly PartitionValue[]
  readonly to?: PartitionValue | readonly PartitionValue[]
}

/** The values of the partition; `null` is the rows without one. */
export interface ListPartition {
  readonly in: readonly PartitionValue[]
}

export interface HashPartition {
  readonly modulus: number
  readonly remainder: number
}

/** Which rows a partition holds; `"default"` takes those no other one does, not with `hash`. */
export type PartitionDef = RangePartition | ListPartition | HashPartition | "default"

/**
 * Options accepted as the third argument of {@link defineTable}. Kept
 * open so follow-ups (triggers, …) can land additively.
 */
export interface TableOptions {
  readonly constraints?: TableConstraints
  readonly indexes?: readonly IndexDef[]
  /**
   * Human-readable comment attached to the table itself. Surfaces as
   * `COMMENT ON TABLE "tbl" IS '…'` on PG and as `ALTER TABLE … COMMENT
   * = '…'` on MySQL (MySQL also accepts the comment inline in `CREATE
   * TABLE`, but sumak's standalone CommentNode emits the ALTER form so
   * the diff path is uniform across "create" vs "edit"). SQLite and
   * MSSQL refuse at print time. See {@link FEATURES.OBJECT_COMMENTS}.
   */
  readonly comment?: string
  /**
   * The database a table lives in when it is not the connection's: SQL Server prints
   * `[Other].[dbo].[t]` and MySQL a backtick-quoted `Other.t`. The table is typed and queryable but outside the
   * migration: it is never created, altered, dropped, compared or read. PostgreSQL and SQLite
   * refuse it when a statement is printed.
   */
  readonly catalog?: string

  /**
   * SQLite only: `STRICT`. Every column then prints one of INTEGER, REAL, TEXT and BLOB, so a
   * `boolean` is an INTEGER and a `timestamp` is TEXT. Other dialects ignore it. An existing
   * table cannot be changed to or from it.
   */
  readonly strict?: boolean
  /** SQLite only: `WITHOUT ROWID`, which needs a primary key and no `serial()`. Other dialects ignore it. */
  readonly withoutRowid?: boolean
  /**
   * PostgreSQL: the key of a partitioned table. Queries see one table. The primary key and every
   * unique key have to hold the whole partition key, and the key of a table that exists cannot
   * change. The other dialects refuse it when the table is printed.
   *
   * ```ts
   * import { defineTable, integer, timestamptz } from "sumak"
   *
   * const events = defineTable(
   *   "events",
   *   { id: integer().notNull(), createdAt: timestamptz().notNull() },
   *   {
   *     constraints: { primaryKey: ["id", "createdAt"] },
   *     partitionBy: { range: ["createdAt"] },
   *     partitions: {
   *       events_2026: { from: "2026-01-01T00:00:00Z", to: "2027-01-01T00:00:00Z" },
   *       events_rest: "default",
   *     },
   *   },
   * )
   * ```
   */
  readonly partitionBy?: PartitionBy
  /**
   * The partitions by name, as the database has it; `"archive.events_2025"` is one in another
   * namespace. A migration creates one that is new, drops one that is gone with
   * `allowDestructive`, and detaches and attaches one with other bounds. Left out, partitions are
   * made elsewhere and no migration touches them; `{}` means the table has none.
   */
  readonly partitions?: Readonly<Record<string, PartitionDef>>
}

/**
 * What `fts5()` takes besides the columns: the options of `CREATE VIRTUAL TABLE … USING fts5`.
 *
 * ```ts
 * import { integer, text } from "sumak"
 * import { fts5 } from "sumak/sqlite"
 *
 * fts5(
 *   "notes",
 *   { text: text().notNull(), userId: integer().notNull() },
 *   { unindexed: ["userId"], tokenize: "trigram", prefix: [2, 3] },
 * )
 * ```
 */
export interface Fts5Options<Column extends string = string> {
  /**
   * The table of the schema whose text is indexed; every column of the FTS5 table is a column of
   * it. Without it the FTS5 table holds the text itself.
   */
  readonly content?: string
  /** The column of `content` that is the `rowid` here. Default: its integer primary key. */
  readonly contentRowid?: string
  /**
   * Create the triggers `<name>_ai`, `<name>_ad` and `<name>_au` on `content`, which index each row
   * that is inserted, deleted or updated. Default: true. `INSERT OR REPLACE` deletes the old row
   * without its trigger unless `PRAGMA recursive_triggers` is on. With `false` the index is yours to
   * keep in step.
   */
  readonly sync?: boolean
  /** Columns that are stored and returned but not searched. */
  readonly unindexed?: readonly Column[]
  /** The tokenizer with its arguments, as in `"porter unicode61 remove_diacritics 2"`. */
  readonly tokenize?: string
  /** The lengths of the prefixes that get an index of their own, for searches like `"sql*"` in the mode `"boolean"`. */
  readonly prefix?: readonly number[]
  /** What is kept of each match; less than `"full"` is smaller and cannot search phrases. */
  readonly detail?: "full" | "column" | "none"
  /** `false` leaves out the sizes `textRank()` works with, which it then counts at each search. */
  readonly columnsize?: boolean
}

export interface TableDefinition<
  TName extends string = string,
  TColumns extends Record<string, ColumnBuilder<any, any, any>> = Record<
    string,
    ColumnBuilder<any, any, any>
  >,
  TRefs extends string = string,
> {
  readonly name: TName
  readonly columns: TColumns
  /** The `table.column` targets of this table's table-level foreign keys. */
  readonly __refs?: TRefs
  readonly constraints?: TableConstraints
  readonly indexes?: readonly IndexDef[]
  readonly comment?: string
  readonly catalog?: string
  readonly strict?: boolean
  readonly withoutRowid?: boolean
  /** Set by `fts5()`: a SQLite FTS5 table. */
  readonly fts5?: Fts5Options
  readonly partitionBy?: PartitionBy
  readonly partitions?: Readonly<Record<string, PartitionDef>>
}

/**
 * Define a table schema with typed columns.
 *
 * ```ts
 * import { boolean, defineTable, integer, serial, text } from "sumak"
 *
 * const users = defineTable("users", {
 *   id: serial().primaryKey(),
 *   name: text().notNull(),
 *   email: text().notNull(),
 *   active: boolean().defaultTo(true),
 * })
 *
 * const orderItems = defineTable(
 *   "order_items",
 *   { orderId: integer().notNull(), sku: text().notNull(), qty: integer().notNull() },
 *   {
 *     constraints: {
 *       primaryKey: ["orderId", "sku"],
 *       checks: [{ name: "ck_qty_positive", expression: "qty > 0" }],
 *     },
 *   },
 * )
 * ```
 */
export function defineTable<
  TName extends string,
  TColumns extends Record<string, ColumnBuilder<any, any, any>>,
  const TOptions extends TableOptions = {},
>(
  name: TName,
  columns: TColumns,
  options?: TOptions & CheckTableOptions<keyof TColumns & string, TOptions>,
): TableDefinition<TName, TColumns, ForeignKeyTargets<TOptions>> {
  const base: TableDefinition<TName, TColumns, ForeignKeyTargets<TOptions>> = { name, columns }
  const withConstraints = options?.constraints
    ? { ...base, constraints: options.constraints }
    : base
  const withIndexes = options?.indexes
    ? { ...withConstraints, indexes: options.indexes }
    : withConstraints
  const withComment =
    options?.comment !== undefined ? { ...withIndexes, comment: options.comment } : withIndexes
  const withCatalog =
    options?.catalog !== undefined ? { ...withComment, catalog: options.catalog } : withComment
  return Object.freeze(withTableOptions(withCatalog, options ?? {}))
}

type KeyColumns<K> = K extends readonly (infer C)[]
  ? C
  : K extends { readonly columns: readonly (infer C)[] }
    ? C
    : never

type IndexColumnName<I> = I extends string ? I : I extends { readonly column: infer C } ? C : never

type UsedColumns<O> =
  | (O extends { readonly constraints: { readonly primaryKey: infer P } } ? KeyColumns<P> : never)
  | (O extends { readonly constraints: { readonly uniques: readonly (infer U)[] } }
      ? KeyColumns<U>
      : never)
  | (O extends { readonly constraints: { readonly foreignKeys: readonly (infer F)[] } }
      ? F extends { readonly columns: readonly (infer C)[] }
        ? C
        : never
      : never)
  | (O extends { readonly indexes: readonly { readonly columns: readonly (infer I)[] }[] }
      ? IndexColumnName<I>
      : never)
  | (O extends { readonly indexes: readonly { readonly include: readonly (infer N)[] }[] }
      ? N
      : never)
  | PartitionColumns<O>

type PartitionColumns<O> = O extends { readonly partitionBy: infer P }
  ? P extends { readonly range: readonly (infer C)[] }
    ? C
    : P extends { readonly list: readonly (infer C)[] }
      ? C
      : P extends { readonly hash: readonly (infer C)[] }
        ? C
        : never
  : never

/** The partition key columns a key is without. */
type Lacks<O, K> = Exclude<PartitionColumns<O>, KeyColumns<K>>

type LackingKeys<O> =
  | (O extends { readonly constraints: { readonly primaryKey: infer P } } ? Lacks<O, P> : never)
  | (O extends { readonly constraints: { readonly uniques: readonly (infer U)[] } }
      ? U extends unknown
        ? Lacks<O, U>
        : never
      : never)

type PartitionShape<P> = P extends { readonly range: unknown }
  ? RangePartition & { readonly in?: never; readonly modulus?: never }
  : P extends { readonly list: unknown }
    ? ListPartition
    : HashPartition

/** The partitions whose bounds are not of the strategy of the table. */
type WrongPartitions<O> = O extends { readonly partitionBy: infer P; readonly partitions: infer D }
  ? {
      [K in keyof D]: D[K] extends
        | PartitionShape<P>
        | (P extends { readonly hash: unknown } ? never : "default")
        ? never
        : K
    }[keyof D]
  : never

/** `unknown` when every column the options name exists; otherwise a type no value fits, whose keys say which column is missing. */
export type CheckTableOptions<Columns extends string, O> = [
  Exclude<UsedColumns<O>, Columns>,
] extends [never]
  ? [LackingKeys<O>] extends [never]
    ? [WrongPartitions<O>] extends [never]
      ? unknown
      : Problem<`partition "${WrongPartitions<O> & string}" does not have the bounds of its strategy`>
    : Problem<`a unique key lacks the partition key column "${LackingKeys<O> & string}"`>
  : Problem<`unknown column "${Exclude<UsedColumns<O>, Columns> & string}"`>

/** The `table.column` targets of the foreign keys in a table's options. */
export type ForeignKeyTargets<O> = O extends {
  readonly constraints: { readonly foreignKeys: readonly (infer F)[] }
}
  ? F extends {
      readonly references: {
        readonly table: infer T extends string
        readonly columns: readonly (infer C extends string)[]
      }
    }
    ? `${T}.${C}`
    : never
  : never

// ── Runtime helpers ───────────────────────────────────────────────────

/**
 * Normalized table shape — what sumak's internals see after lowering
 * either raw `{ id: serial() }` columns maps or {@link TableDefinition}
 * wrappers into a single form. Not exported; the `sumak({ tables })`
 * public surface still accepts both.
 */
export interface NormalizedTable {
  readonly columns: Record<string, ColumnBuilder<any, any, any>>
  readonly constraints?: TableConstraints
  readonly indexes?: readonly IndexDef[]
  /** Table-level comment; same surface as {@link TableOptions.comment}. */
  readonly comment?: string
  /** Same surface as {@link TableOptions.catalog}. */
  readonly catalog?: string
  readonly strict?: boolean
  readonly withoutRowid?: boolean
  /** Same surface as {@link TableOptions.partitionBy}. */
  readonly partitionBy?: PartitionBy
  readonly partitions?: Readonly<Record<string, PartitionDef>>
  readonly fts5?: Fts5Options
}

type Binder = (
  name: string,
  table: NormalizedTable,
  tables: Readonly<Record<string, NormalizedTable>>,
) => NormalizedTable

const binders = new WeakMap<object, Binder>()

/** Finish a table once the others are known; what does it stays out of an app without such a table. */
export function bindLater(options: Fts5Options, binder: Binder): void {
  binders.set(options, binder)
}

/** Runs what {@link bindLater} was given, in place. */
export function bindTables<R extends Record<string, NormalizedTable>>(tables: R): R {
  for (const [name, table] of Object.entries(tables)) {
    const binder = table.fts5 && binders.get(table.fts5)
    if (binder) (tables as Record<string, NormalizedTable>)[name] = binder(name, table, tables)
  }
  return tables
}

const normalizedTables = new WeakSet<object>()

/** Records that `tables` is already in the normalized shape, so it is not lowered again. */
export function markNormalized<R extends Record<string, NormalizedTable>>(tables: R): R {
  normalizedTables.add(tables)
  return tables
}

export function isNormalizedRecord(tables: object): boolean {
  return normalizedTables.has(tables)
}

const TABLE_DEF_MARKERS = ["name", "columns"] as const

/**
 * Detect a {@link TableDefinition} vs a raw columns map. A raw columns
 * map has a `ColumnBuilder` at every top-level key; a TableDefinition
 * has `name: string` + `columns: Record<...>`. We check the marker
 * shape rather than instanceof because ColumnBuilder instances are
 * plain objects with a `_def` field.
 */
export function isTableDefinition(entry: unknown): entry is TableDefinition {
  if (entry === null || typeof entry !== "object") return false
  const obj = entry as Record<string, unknown>
  return TABLE_DEF_MARKERS.every((k) => k in obj) && typeof obj["name"] === "string"
}

/** @internal */
export function withTableOptions<T extends object>(
  table: T,
  from: Pick<NormalizedTable, "strict" | "withoutRowid" | "fts5" | "partitionBy" | "partitions">,
): T {
  return {
    ...table,
    ...(from.strict ? { strict: true } : {}),
    ...(from.withoutRowid ? { withoutRowid: true } : {}),
    ...(from.fts5 ? { fts5: from.fts5 } : {}),
    ...(from.partitionBy === undefined ? {} : { partitionBy: from.partitionBy }),
    ...(from.partitions === undefined ? {} : { partitions: from.partitions }),
  }
}

/**
 * Lower a public table entry into the internal {@link NormalizedTable}
 * shape.
 *
 * @internal
 */
export function normalizeTableEntry(
  entry: Record<string, ColumnBuilder<any, any, any>> | TableDefinition,
): NormalizedTable {
  if (isTableDefinition(entry)) {
    const out: NormalizedTable = { columns: entry.columns }
    if (entry.constraints)
      (out as { constraints?: TableConstraints }).constraints = entry.constraints
    if (entry.indexes) (out as { indexes?: readonly IndexDef[] }).indexes = entry.indexes
    if (entry.comment !== undefined) (out as { comment?: string }).comment = entry.comment
    if (entry.catalog !== undefined) (out as { catalog?: string }).catalog = entry.catalog
    return withTableOptions(out, entry)
  }
  return { columns: entry }
}

/**
 * Resolve a {@link CheckDef} to either a raw SQL string or a pre-built
 * AST node, matching the two shapes the column-level `.check(...)` API
 * accepts.
 *
 * @internal
 */
export function resolveCheckExpression(expr: Expression<boolean> | string): {
  sql: string
  node?: ExpressionNode
} {
  if (typeof expr === "string") return { sql: expr }
  const node = (expr as unknown as { node: ExpressionNode }).node
  return { sql: "", node }
}

/**
 * Normalize a {@link PrimaryKeyDef} / {@link UniqueDef} to a stable
 * `{ name?, columns }` record for diff comparison + DDL emission.
 *
 * @internal
 */
export function normalizeKeyDef(def: PrimaryKeyDef | UniqueDef): {
  name?: string
  columns: string[]
} {
  if (Array.isArray(def)) return { columns: [...def] }
  const obj = def as { name?: string; columns: readonly string[] }
  return obj.name === undefined
    ? { columns: [...obj.columns] }
    : { name: obj.name, columns: [...obj.columns] }
}

/**
 * Normalize a {@link UniqueDef} to its full shape — same as
 * {@link normalizeKeyDef} but preserves `nullsNotDistinct` and `deferrable`.
 *
 * @internal
 */
export function normalizeUniqueDef(def: UniqueDef): {
  name?: string
  columns: string[]
  nullsNotDistinct?: boolean
  deferrable?: Deferrable
} {
  if (Array.isArray(def)) return { columns: [...def] }
  const obj = def as Exclude<UniqueDef, readonly string[]>
  const out: ReturnType<typeof normalizeUniqueDef> = { columns: [...obj.columns] }
  if (obj.name !== undefined) out.name = obj.name
  if (obj.nullsNotDistinct) out.nullsNotDistinct = true
  if (obj.deferrable !== undefined) out.deferrable = obj.deferrable
  return out
}

/**
 * Normalize an {@link ExcludeDef} to a stable record for diff
 * comparison and downstream materialization. Drops `method` / `where`
 * when unset so the resulting record stays compact, but preserves
 * `expr` and `operator` per element verbatim — the printer is the
 * place that quotes identifiers and validates operator tokens, not
 * this layer.
 *
 * @internal
 */
export function normalizeExcludeDef(def: ExcludeDef): {
  name?: string
  method?: string
  elements: ExcludeElementDef[]
  where?: Expression<boolean> | string
} {
  const elements = def.elements.map((e) => ({ expr: e.expr, operator: e.operator }))
  const out: {
    name?: string
    method?: string
    elements: ExcludeElementDef[]
    where?: Expression<boolean> | string
  } = { elements }
  if (def.name !== undefined) out.name = def.name
  if (def.method !== undefined) out.method = def.method
  if (def.where !== undefined) out.where = def.where
  return out
}

/**
 * Extract the column type map from a table definition.
 * Used to build the DB type.
 *
 * ```ts
 * import { defineTable, serial, text } from "sumak"
 * import type { InferTable } from "sumak"
 *
 * const usersTable = defineTable("users", { id: serial().primaryKey(), name: text().notNull() })
 * const postsTable = defineTable("posts", { id: serial().primaryKey(), title: text().notNull() })
 *
 * type DB = {
 *   users: InferTable<typeof usersTable>
 *   posts: InferTable<typeof postsTable>
 * }
 * ```
 */
export type InferTable<T extends TableDefinition> =
  T extends TableDefinition<any, infer Cols>
    ? {
        [K in keyof Cols]: Cols[K] extends ColumnBuilder<infer S, infer I, infer U>
          ? ColumnType<S, I, U>
          : never
      }
    : never
