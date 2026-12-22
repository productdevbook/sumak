import type {
  AlterColumnSet,
  AlterTableAction,
  AlterTableNode,
  ColumnDefinitionNode,
  CommentNode,
  CreateFunctionNode,
  CreateIndexNode,
  CreateTableNode,
  CreateTriggerNode,
  CreateViewNode,
  DDLNode,
  DropIndexNode,
  DropTableNode,
  ExcludeConstraintNode,
  IndexColumnNode,
  TableConstraintNode,
  UniqueConstraintNode,
} from "../ast/ddl-nodes.ts"
import type { ExpressionNode } from "../ast/nodes.ts"
import type { TableRefNode } from "../ast/nodes.ts"
import { tableRef } from "../ast/nodes.ts"
import type { DialectLike } from "../dialect/types.ts"
import { InvalidMigrationPlanError, InvalidSchemaError, SumakError } from "../errors.ts"
import { mapColumnType, oneOfExpression } from "../printer/ddl-types.ts"
import type { ColumnShape } from "../printer/ddl-types.ts"
import { withoutCatalogTables } from "../schema/catalog.ts"
import type { ColumnBuilder, ColumnDef } from "../schema/column.ts"
import { isSchema } from "../schema/define-schema.ts"
import type { Schema } from "../schema/define-schema.ts"
import type { GrantDef } from "../schema/role.ts"
import { joinTableKey, splitTableKey } from "../schema/table-key.ts"
import {
  isNormalizedRecord,
  isTableDefinition,
  normalizeExcludeDef,
  normalizeKeyDef,
  normalizeUniqueDef,
  resolveCheckExpression,
  withSqliteOptions,
} from "../schema/table.ts"
import type {
  CheckDef,
  ExcludeDef,
  ForeignKeyDef,
  IndexDef,
  NormalizedTable,
  PrimaryKeyDef,
  TableConstraints,
  TableDefinition,
  UniqueDef,
} from "../schema/table.ts"
import type { SQLDialect } from "../types.ts"
import { columnConstraintName, oldEnumName } from "../utils/constraint-name.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import { quoteStringLiteral } from "../utils/security.ts"
import { lowerSchema } from "./lower.ts"
import { onlineTable } from "./online.ts"
import { rebuildSqliteTable } from "./rebuild-sqlite.ts"
import { renameDefinitions, renameObjects, renamingOf, shapeOfTables } from "./renames.ts"
import { assertNamespacesSupported, diffNamespaces, diffSequences } from "./schema-namespaces.ts"
import type { SequencesMap } from "./schema-namespaces.ts"
import { callNames, canonicalJson, diffEnums, diffViews, enumsInUse } from "./schema-objects.ts"
import type { EnumDiff, EnumsMap } from "./schema-objects.ts"
import { diffPolicies } from "./schema-policies.ts"
import type { PoliciesList, RlsMap } from "./schema-policies.ts"
import { diffGrants, diffRoles } from "./schema-roles.ts"
import type { RolesMap } from "./schema-roles.ts"
import { diffRoutines } from "./schema-routines.ts"
import { isSchemaSnapshot, reviveSnapshot, splitWithSnapshot } from "./snapshot.ts"
import type { SchemaSnapshot } from "./snapshot.ts"

/**
 * Schema shape — the same `tables` object you'd hand to `sumak({ tables })`.
 * Accepts the legacy flat form (`{ users: { id: serial() } }`), the
 * {@link TableDefinition} form produced by `defineTable(...)`, or a
 * pre-normalized `{ columns, constraints? }` entry. The migration diff
 * operates on the union so migration input and runtime schema stay one
 * source of truth.
 */
export type SchemaDef = Record<
  string,
  | Record<string, ColumnBuilder<any, any, any>>
  | TableDefinition<string, Record<string, ColumnBuilder<any, any, any>>>
  | NormalizedTable
>

/**
 * What the diff entry points accept on either side: a {@link Schema}
 * from `defineSchema()` or the plain tables record.
 */
export type SchemaLike = SchemaDef | Schema<any>

/**
 * Options for {@link diffSchemas}.
 */
export interface DiffOptions {
  /**
   * Allow destructive operations (DROP TABLE, DROP COLUMN). When false
   * (default), destructive diffs are emitted but wrapped with a
   * `destructive: true` tag, and {@link diffSchemas} throws if the
   * caller didn't opt in. The migration runner sets this to true
   * after an interactive confirmation.
   *
   * Set to "ignore" to skip destructive changes entirely — useful for
   * idempotent "ensure the schema at least has these tables" migrations.
   */
  allowDestructive?: boolean | "ignore"

  /**
   * Explicit rename declarations. Without these, a column rename
   * looks like DROP old + ADD new to the structural diff — which
   * means data loss. Pass an entry per rename to turn the pair of
   * actions into a single `ALTER TABLE … RENAME COLUMN`:
   *
   * ```ts
   * import { defineSchema, serial, text } from "sumak"
   * import { diffSchemas } from "sumak/migrate"
   *
   * const before = defineSchema({ tables: { users: { id: serial().primaryKey(), old_name: text() } } })
   * const after = defineSchema({ tables: { users: { id: serial().primaryKey(), new_name: text() } } })
   *
   * diffSchemas(before, after, {
   *   renames: { columns: { "users.old_name": "new_name" } },
   * })
   * ```
   *
   * Format: `"<table>.<old_column>": "<new_column>"` for columns (the table is the one
   * named in the after schema), `"<old_table>"` for tables. A column entry whose old column
   * is not in the before schema, or whose new column is not in the after schema, throws
   * {@link MigrationRenameError}, and so does a table entry; an entry that is already applied (new
   * name present, old absent in the before schema) is skipped, so a migration history survives
   * replays, and so is one for a table the plan creates.
   */
  renames?: {
    /** `{ "table.old_col": "new_col" }`. The table is the one in the key. */
    columns?: Record<string, string>
    /** `{ "old_table": "new_table" }`. */
    tables?: Record<string, string>
  }

  /**
   * Per-column `USING <expression>` clauses for type changes. PG
   * rejects `ALTER COLUMN … SET DATA TYPE` when the old and new
   * types don't have an implicit cast — the caller has to supply a
   * `USING` expression:
   *
   * ```ts
   * import { sql } from "sumak"
   * import { diffSchemas } from "sumak/migrate"
   *
   * diffSchemas(before, after, {
   *   typeMigrations: {
   *     "users.age": { using: sql`age::int` },
   *   },
   * })
   * ```
   *
   * Keys are `"<table>.<column>"` like `renames.columns`. The
   * expression is a sumak `Expression<any>` (or raw AST
   * `ExpressionNode` for advanced use). On SQLite the table is rebuilt
   * and the expression is what the copy selects for the column. MSSQL
   * and MySQL silently drop the `USING` clause at print time — the
   * syntax is PG-only.
   */
  typeMigrations?: Record<
    string,
    {
      using:
        | { node: import("../ast/nodes.ts").ExpressionNode }
        | import("../ast/nodes.ts").ExpressionNode
    }
  >

  /**
   * Values for a NOT NULL column without a default that is added to an existing table. Keys are
   * `"<table>.<column>"` like `renames.columns`:
   *
   * ```ts
   * import { sql } from "sumak"
   * import { diffSchemas } from "sumak/migrate"
   *
   * diffSchemas(before, after, { backfill: { "users.nickname": sql`''` } })
   * ```
   *
   * The column is added nullable, every row is set to the expression, then the column is made
   * NOT NULL. On SQLite a constant becomes the column's default and the column is added NOT NULL
   * in one step; anything else, and any table that is rebuilt, gets it as the value the copy
   * selects. Without an entry the diff throws.
   */
  backfill?: Record<
    string,
    { node: import("../ast/nodes.ts").ExpressionNode } | import("../ast/nodes.ts").ExpressionNode
  >

  /**
   * PostgreSQL cannot remove or reorder the values of an enum, so such a change throws
   * {@link EnumMigrationError}. With `true` the type is built anew: the old one is renamed, the
   * new one is created, every column that uses it is cast through text, and the old one is
   * dropped. The steps run in one transaction. A row that holds a removed value fails the cast
   * and rolls everything back, and so does a view or policy that depends on the column. The
   * change is destructive: it needs `allowDestructive: true` as well.
   *
   * ```ts
   * import { defineSchema, serial, text } from "sumak"
   * import { diffSchemas } from "sumak/migrate"
   *
   * const tables = { users: { id: serial().primaryKey(), name: text() } }
   * const before = defineSchema({ tables, enums: { mood: ["sad", "ok", "happy"] } })
   * const after = defineSchema({ tables, enums: { mood: ["ok", "happy"] } })
   *
   * diffSchemas(before, after, { enumRebuild: true, allowDestructive: true })
   * ```
   */
  enumRebuild?: boolean

  /**
   * PostgreSQL: change the tables that exist without a long lock. A FOREIGN KEY or CHECK is added
   * `NOT VALID` and checked by `VALIDATE CONSTRAINT` at the end of the plan, in a transaction of
   * its own. SET NOT NULL is proven by such a CHECK first, which is dropped again. A foreign key
   * on a partitioned table stays plain, and so does everything on the other dialects. Default: false.
   *
   * ```ts
   * import { planMigration } from "sumak/migrate"
   *
   * const plan = planMigration(db, before, after, { safe: true })
   * plan.steps.map((s) => s.sql)
   * // ALTER TABLE "users" ADD CONSTRAINT "users_email_not_null" CHECK (("email" IS NOT NULL)) NOT VALID
   * // ALTER TABLE "users" VALIDATE CONSTRAINT "users_email_not_null"
   * // ALTER TABLE "users" ALTER COLUMN "email" SET NOT NULL
   * // ALTER TABLE "users" DROP CONSTRAINT "users_email_not_null"
   * ```
   */
  safe?: boolean

  /**
   * PostgreSQL: create and drop every index of a table that exists with `CONCURRENTLY`, outside a
   * transaction, so writes to the table go on. An index can ask for it alone with
   * `concurrently: true`. Plain are the indexes of a table the plan creates or drops and those of a
   * partitioned table, where PostgreSQL refuses it. The other dialects ignore it. Default: false.
   *
   * ```ts
   * import { applyMigration } from "sumak/migrate"
   *
   * await applyMigration(db, before, after, { concurrentIndexes: true })
   * // CREATE INDEX CONCURRENTLY "users_email_idx" ON "users" ("email")
   * ```
   */
  concurrentIndexes?: boolean

  /**
   * Whether the SQLite the steps will run on alters NOT NULL and CHECK in place (3.53);
   * `planMigration` sets it from the version of the dialect. Without it the table is rebuilt.
   * @internal
   */
  alterConstraints?: boolean

  /**
   * The dialect the steps will print on, by name or as a value; `planMigration` sets it to that of
   * `db`. Without it the diff plans the PostgreSQL form. A snapshot as `before` needs the value, the
   * one it was made with: `{ dialect: pgDialect() }`.
   */
  dialect?: DialectLike
}

/**
 * Compute the DDL steps that bring `before` up to `after`. `before` can also be a snapshot from
 * `serializeSchema()`, whose stored SQL is compared with the SQL `after` prints.
 *
 * Ordering is chosen so the migration is safe to apply as a single
 * transaction on PG:
 *   1. DROP CONSTRAINT / DROP INDEX on surviving tables, and the indexes of tables about to be
 *      dropped (this releases every foreign key that points at a dropped table or column).
 *   2. DROP columns on surviving tables.
 *   3. DROP tables no longer present, a table that references another dropped table first.
 *   4. CREATE new tables (with their FKs; FK targets already exist by
 *      virtue of depth-first creation below).
 *   5. ADD columns to surviving tables.
 *   6. ALTER column attrs (NOT NULL, default, type) on surviving cols.
 *   7. VALIDATE CONSTRAINT and the SET NOT NULL it proves, with `safe`.
 *
 * FKs between new tables are resolved via topological ordering — a
 * table that references another new table comes after it.
 */
export function diffSchemas(
  beforeInput: SchemaLike | SchemaSnapshot,
  afterInput: SchemaLike,
  options: DiffOptions = {},
): DDLNode[] {
  const { before: given, after } = isSchemaSnapshot(beforeInput)
    ? splitWithSnapshot(beforeInput, splitSchema(afterInput), options.dialect)
    : { before: splitSchema(beforeInput), after: splitSchema(afterInput) }
  const dialect = typeof options.dialect === "object" ? options.dialect.name : options.dialect
  const opts = { ...options, dialect }
  const beforeNorm = normalizeSchema(given.tables)
  const afterNorm = normalizeSchema(after.tables)
  for (const side of [
    { ...given, tables: Object.keys(beforeNorm) },
    { ...after, tables: Object.keys(afterNorm) },
  ]) {
    assertNamespacesSupported(opts.dialect, side)
  }

  // Everything the database renames along with a table or a column is compared under its new name:
  // the keys, indexes and references, and the triggers, policies and grants of the table.
  const renaming = renamingOf(opts.renames, shapeOfTables(beforeNorm), shapeOfTables(afterNorm))
  const before = renaming.empty ? given : renameObjects(given, renaming.forward)
  const beforeAfterRename: Record<string, NormalizedTable> = Object.fromEntries(
    Object.entries(beforeNorm).map(([name, entry]) => [renaming.forward.table(name), entry]),
  )
  assertTableRenames(opts.renames?.tables ?? {}, beforeNorm, afterNorm)
  assertColumnRenames(opts.renames?.columns ?? {}, beforeAfterRename, afterNorm)
  if (opts.dialect !== undefined) assertColumnTypes(opts.dialect, afterNorm)

  const beforeTables = new Set(Object.keys(beforeAfterRename))
  const afterTables = new Set(Object.keys(afterNorm))

  const removed = [...beforeTables].filter((t) => !afterTables.has(t))
  const added = [...afterTables].filter((t) => !beforeTables.has(t))
  const shared = [...afterTables].filter((t) => beforeTables.has(t))

  const dropKeys: DDLNode[] = []
  const dropColumns: DDLNode[] = []
  const dropTables: DDLNode[] = []
  const additive: DDLNode[] = []
  const trailing: DDLNode[] = []
  const ignoreNamespaceRemovals = opts.allowDestructive === "ignore"
  const roleDiff = diffRoles(before.roles, after.roles, ignoreNamespaceRemovals)
  const namespaceDiff = diffNamespaces(before.schemas, after.schemas, ignoreNamespaceRemovals)
  const sequenceDiff = diffSequences(before.sequences, after.sequences, ignoreNamespaceRemovals)
  additive.push(
    ...roleDiff.create,
    ...roleDiff.alter,
    ...namespaceDiff.create,
    ...sequenceDiff.create,
    ...sequenceDiff.alter,
  )

  const enumDiff =
    opts.dialect === undefined || opts.dialect === "pg"
      ? diffEnums(before.enums, after.enums, opts.enumRebuild === true && !ignoreNamespaceRemovals)
      : { create: [], addValues: [], drop: [], removed: [], rebuilt: [] }
  const { columns: columnRenames, tables: tableRenames } = renaming.entries
  const enumRebuild = rebuildEnums(
    enumDiff,
    before.enums,
    beforeAfterRename,
    afterNorm,
    columnRenames,
  )
  if (enumDiff.removed.length > 0) {
    const stillUsed = enumsInUse(
      Object.values(afterNorm).flatMap((t) => Object.values(t.columns).map((c) => c._def.dataType)),
      enumDiff.removed,
    )
    if (stillUsed.size > 0) {
      throw new InvalidMigrationPlanError(
        `cannot drop enum ${[...stillUsed].map((n) => `"${n}"`).join(", ")}: a column in the target schema still uses it`,
      )
    }
  }
  additive.push(...enumDiff.create, ...enumRebuild.first)
  const ignoreRemovals = opts.allowDestructive === "ignore"
  const removedTables = new Set(ignoreRemovals ? [] : removed)
  const routineDiff = diffRoutines(before, after, { ignoreRemovals, removedTables })
  if (!ignoreRemovals) assertNoDanglingCalls(before, after)
  const viewDiff = diffViews(before.views, after.views, ignoreRemovals, routineDiff.droppedNames)
  const grantDiff = diffGrants(before.grants, after.grants, removedTables)
  const policyDiff = diffPolicies(before, after, {
    ignoreRemovals,
    removedTables,
    droppedFunctions: routineDiff.droppedNames,
  })

  // ── DROP INDEXES on removed tables ────────────────────────────
  // Indexes belong to tables; dropping an index before its owning
  // table keeps the DDL replayable (and makes the intent visible in
  // the plan). Shared-table index changes are handled below per-table.
  for (const t of removed) {
    for (const idx of beforeAfterRename[t]!.indexes ?? []) {
      dropKeys.push(dropIndexNode(t, idx.name))
    }
  }

  // ── DROP TABLES ───────────────────────────────────────────────
  for (const t of topoSortForCreation(removed, beforeAfterRename).reverse()) {
    dropTables.push({
      type: "drop_table",
      table: tableRefOf(t),
      ifExists: true,
    } satisfies DropTableNode)
  }

  // ── CREATE TABLES (topo order by FK references) ───────────────
  const createdInOrder = topoSortForCreation(added, afterNorm)
  for (const t of createdInOrder) {
    additive.push(createTableFromSchema(t, afterNorm[t]!))
  }
  additive.push(...sequenceDiff.owned)

  // ── CREATE INDEXES on newly added tables ──────────────────────
  for (const t of createdInOrder) {
    for (const idx of afterNorm[t]!.indexes ?? []) {
      additive.push(createIndexFromDef(t, idx))
    }
  }

  // ── COMMENT ON for newly created tables ───────────────────────
  // PG's `CREATE TABLE` syntax has no inline comment form, so a table-
  // or column-level comment on a freshly created table is emitted as a
  // follow-up `COMMENT ON …` statement. MySQL's DDL printer reads the
  // inline column-level comment off `ColumnDefinitionNode.comment`
  // directly (set by `columnDefinitionFromBuilder`) and ignores these
  // CommentNodes for table-comments-on-create. (Table-comment on
  // create still emits a separate node — MySQL's printer rewrites it
  // to `ALTER TABLE … COMMENT = …`; on PG it's the canonical form.)
  for (const t of createdInOrder) {
    additive.push(...commentNodesForTable(t, undefined, afterNorm[t]!, opts.dialect))
  }

  // ── ALTER (per shared table) ──────────────────────────────────
  // Normalize typeMigrations entries to bare `ExpressionNode` — the
  // caller may pass either a sumak `Expression<T>` (with a `.node`)
  // or the node directly.
  const typeMigrations: Record<string, ExpressionNode> = {}
  for (const [key, entry] of Object.entries(opts.typeMigrations ?? {})) {
    const using = entry.using
    const node =
      using && typeof using === "object" && "node" in (using as { node?: unknown })
        ? (using as { node: ExpressionNode }).node
        : (using as ExpressionNode)
    typeMigrations[key] = node
  }
  const backfills: Record<string, ExpressionNode> = {}
  for (const [key, entry] of Object.entries(opts.backfill ?? {})) {
    backfills[key] = "node" in entry ? entry.node : entry
  }
  const validate: DDLNode[] = []
  const settle: DDLNode[] = []
  for (const t of shared) {
    const was = renaming.backward.table(t)
    const altered = diffTable(
      t,
      renaming.empty
        ? beforeAfterRename[t]!
        : renameDefinitions(was, beforeAfterRename[t]!, renaming.forward),
      afterNorm[t]!,
      columnRenames,
      typeMigrations,
      ignoreRemovals,
      opts.dialect,
      backfills,
      was,
    )
    const sides = { name: t, before: beforeAfterRename[t]!, after: afterNorm[t]!, diff: altered }
    let tableDiff = altered
    if (opts.dialect === "sqlite") {
      tableDiff = rebuildSqliteTable({
        ...sides,
        typeMigrations,
        backfills,
        tableRenames,
        keepRemoved: ignoreRemovals,
        alterConstraints: opts.alterConstraints === true,
      })
    } else if (opts.dialect === undefined || opts.dialect === "pg") {
      const online = onlineTable({
        ...sides,
        safe: opts.safe === true,
        concurrentIndexes: opts.concurrentIndexes === true,
      })
      tableDiff = online.diff
      validate.push(...online.validate)
      settle.push(...online.settle)
    }
    trailing.push(...tableDiff.trailing)
    dropKeys.push(...tableDiff.dropKeys)
    dropColumns.push(...tableDiff.dropColumns)
    for (const n of tableDiff.additive) additive.push(n)
  }

  // Apply the destructive-gate. `allowDestructive` defaults to false;
  // we still emit the DDL (so the caller can inspect a plan) but
  // throw unless the caller is explicit. The "ignore" mode just drops
  // them — handy for seed / dev flows where stale tables don't matter.
  const destructive: DDLNode[] = [
    ...dropKeys,
    ...dropColumns,
    ...dropTables,
    ...enumDiff.drop,
    ...sequenceDiff.drop,
    ...namespaceDiff.drop,
  ]
  additive.push(...trailing, ...enumRebuild.last)
  additive.push(...grantDiff.grant)
  additive.push(
    ...routineDiff.createFunctions,
    ...viewDiff.create,
    ...routineDiff.createTriggers,
    ...policyDiff.createRls,
    ...policyDiff.createPolicies,
  )
  const dropFirst = [
    ...grantDiff.revoke,
    ...policyDiff.dropPolicies,
    ...policyDiff.dropRls,
    ...routineDiff.dropTriggers,
    ...viewDiff.dropFirst,
    ...routineDiff.dropFunctions,
  ]
  const first = [...enumDiff.addValues, ...renaming.tableNodes, ...dropFirst]
  const checked = [...validate, ...settle]
  const last = [...roleDiff.drop, ...checked]
  if ([...destructive, ...additive, ...last].some(isDestructive)) {
    if (opts.allowDestructive === true) {
      // OK, merge.
    } else if (opts.allowDestructive === "ignore") {
      return [...first, ...additive, ...checked]
    } else {
      throw new DestructiveMigrationError(
        describeDestructive([...destructive, ...additive, ...last].filter(isDestructive)),
      )
    }
  }

  return [...first, ...destructive, ...additive, ...last]
}

/**
 * The steps that replace an enum type by one with other values. They run before the columns of a
 * table are renamed, so they name a column as the database has it; the old type is dropped last,
 * when no column has it any more.
 */
function rebuildEnums(
  enums: EnumDiff,
  before: EnumsMap,
  beforeTables: Record<string, NormalizedTable>,
  afterTables: Record<string, NormalizedTable>,
  columnRenames: Record<string, string>,
): { first: DDLNode[]; last: DDLNode[] } {
  const first: DDLNode[] = []
  const last: DDLNode[] = []
  for (const { name, values } of enums.rebuilt) {
    const type = splitTableKey(name)
    let old = oldEnumName(type.name)
    while (joinTableKey(type.schema, old) in before) old += "_"
    first.push(
      { type: "alter_type_rename", name, newName: old },
      { type: "create_type_enum", name, values: [...values] },
    )
    last.push({ type: "drop_type", names: [joinTableKey(type.schema, old)] })
    const quoted = [type.schema, type.name]
      .flatMap((part) => (part === undefined ? [] : [quoteIdentifier(part, "pg")]))
      .join(".")
    for (const [table, entry] of Object.entries(beforeTables)) {
      const target = afterTables[table]
      if (target === undefined) continue
      for (const [column, builder] of Object.entries(entry.columns)) {
        const def = builder._def
        if (enumsInUse([def.dataType], [name]).size === 0) continue
        const next = target.columns[columnRenames[`${table}.${column}`] ?? column]?._def
        if (next === undefined) continue
        const dims = /(?:\[\])+$/.exec(def.dataType)?.[0] ?? ""
        const value = defaultNodeFromDef(def)
        if (value !== undefined) first.push(alterColumn(table, column, { type: "drop_default" }))
        first.push(
          alterColumn(table, column, {
            type: "set_data_type",
            dataType: def.dataType,
            using: {
              type: "raw",
              sql: `${quoteIdentifier(column, "pg")}::text${dims}::${quoted}${dims}`,
              params: [],
            },
          }),
        )
        if (
          value !== undefined &&
          canonicalJson(value) === canonicalJson(defaultNodeFromDef(next))
        ) {
          first.push(alterColumn(table, column, { type: "set_default", value }))
        }
      }
    }
  }
  return { first, last }
}

/**
 * Thrown when an entry of `renames` names a column or table the schemas do not contain, so a
 * typo cannot silently turn a rename into a drop and an add.
 */
export class MigrationRenameError extends SumakError {
  readonly code = "SUMAK_MIGRATE_RENAME"
  constructor(key: string, reason: string, kind: "columns" | "tables" = "columns") {
    super(`renames.${kind}["${key}"]: ${reason}`)
    this.name = "MigrationRenameError"
  }
}

/** An empty database has nothing to rename: the plan creates the tables under their new names. */
function assertTableRenames(
  renames: Record<string, string>,
  before: Record<string, NormalizedTable>,
  after: Record<string, NormalizedTable>,
): void {
  if (Object.keys(before).length === 0) return
  for (const [from, to] of Object.entries(renames)) {
    if (from === to || to in before) continue
    if (!(from in before)) {
      throw new MigrationRenameError(from, "table not in the before schema", "tables")
    }
    if (!(to in after)) {
      throw new MigrationRenameError(from, `target table "${to}" not in the after schema`, "tables")
    }
  }
}

function assertColumnRenames(
  renames: Record<string, string>,
  before: Record<string, NormalizedTable>,
  after: Record<string, NormalizedTable>,
): void {
  for (const [key, target] of Object.entries(renames)) {
    const dot = [...Object.keys(before), ...Object.keys(after)]
      .filter((t) => key.startsWith(`${t}.`) && key.length > t.length + 1)
      .reduce((best, t) => Math.max(best, t.length), -1)
    const at = dot === -1 ? key.lastIndexOf(".") : dot
    if (at <= 0 || at === key.length - 1) {
      throw new MigrationRenameError(key, 'key must be "<table>.<column>"')
    }
    const table = key.slice(0, at)
    const column = key.slice(at + 1)
    const from = before[table]?.columns
    if (!from) {
      // The plan creates the table, with the column under its new name.
      if (target in (after[table]?.columns ?? {})) continue
      throw new MigrationRenameError(key, "column not in the before schema")
    }
    if (!(column in from)) {
      if (target in from) continue
      throw new MigrationRenameError(key, "column not in the before schema")
    }
    if (!after[table] || !(target in after[table].columns)) {
      throw new MigrationRenameError(key, `target column "${target}" not in the after schema`)
    }
  }
}

/**
 * Thrown when `diffSchemas` would emit destructive operations but the
 * caller didn't opt in via `allowDestructive`. The message enumerates
 * what would be lost so the caller can make an informed decision.
 */
export class DestructiveMigrationError extends SumakError {
  readonly code = "SUMAK_MIGRATE_DESTRUCTIVE"
  constructor(what: string) {
    super(
      `migration contains destructive changes — pass { allowDestructive: true } to apply, ` +
        `or { allowDestructive: "ignore" } to skip. Planned drops:\n  ${what}`,
    )
    this.name = "DestructiveMigrationError"
  }
}

function describeDestructive(nodes: DDLNode[]): string {
  return nodes
    .map((n) => {
      if (n.type === "drop_table") {
        return `DROP TABLE ${n.table.schema ? `${n.table.schema}.` : ""}${n.table.name}`
      }
      if (n.type === "drop_type") return `DROP TYPE ${n.names.join(", ")}`
      if (n.type === "drop_sequence")
        return `DROP SEQUENCE ${n.schema ? `${n.schema}.` : ""}${n.name}`
      if (n.type === "drop_schema") return `DROP SCHEMA ${n.name}`
      if (n.type === "drop_role") return `DROP ROLE ${n.name}`
      if (n.type === "drop_index") return `DROP INDEX ${n.name}`
      if (n.type === "rebuild_copy") return `REBUILD TABLE ${n.from.name}`
      if (n.type === "alter_table") {
        const drops = n.actions
          .filter((a) => a.kind === "drop_column")
          .map((a) => `${n.table.name}.${(a as { kind: "drop_column"; column: string }).column}`)
        if (drops.length) return `DROP COLUMN ${drops.join(", ")}`
        const keys = n.actions.flatMap((a) => (a.kind === "drop_constraint" ? [a.name] : []))
        if (keys.length)
          return `DROP CONSTRAINT ${keys.map((k) => `${n.table.name}.${k}`).join(", ")}`
        const narrowed = n.actions.flatMap((a) =>
          a.kind === "alter_column" && a.set.type === "set_data_type" && a.set.narrowing
            ? [a.column]
            : [],
        )
        if (narrowed.length) {
          return `NARROW TYPE ${narrowed.map((c) => `${n.table.name}.${c}`).join(", ")}`
        }
        const identities = n.actions.flatMap((a) =>
          a.kind === "alter_column" && a.set.type === "drop_identity" ? [a.column] : [],
        )
        if (identities.length) {
          return `DROP IDENTITY ${identities.map((c) => `${n.table.name}.${c}`).join(", ")}`
        }
        return `ALTER TABLE ${n.table.name}`
      }
      return n.type
    })
    .join("\n  ")
}

/**
 * Whether a step can lose data or schema the caller may not expect: dropping a table, column,
 * index, constraint, type or schema, truncating, dropping an identity, or narrowing a column's type. The diff gate,
 * `MigrationPlan.hasDestructiveSteps` and the CLI all read this one definition.
 */
export function isDestructive(node: DDLNode): boolean {
  switch (node.type) {
    case "drop_table":
      return node.rebuild !== true
    case "drop_type":
    case "drop_schema":
    case "drop_role":
    case "truncate_table":
      return true
    case "drop_index":
      return node.recreated !== true
    case "rebuild_copy":
      return node.destructive === true
    case "drop_sequence":
      return node.ownedByIdentity !== true
    case "alter_table":
      return node.actions.some(
        (a) =>
          (a.kind === "drop_column" && a.recreated !== true) ||
          (a.kind === "drop_constraint" && a.relax !== true) ||
          (a.kind === "alter_column" &&
            (a.set.type === "drop_identity" ||
              (a.set.type === "set_data_type" && a.set.narrowing === true))),
      )
    default:
      return false
  }
}

// ── Per-table diff ──

export interface TableDiff {
  dropKeys: DDLNode[]
  dropColumns: DDLNode[]
  additive: DDLNode[]
  trailing: DDLNode[]
  /** After name to before name of the columns that are renamed. */
  renamedTo: ReadonlyMap<string, string>
  removed: readonly string[]
  /** Set when a constraint without a name goes, which only a rebuild can do. */
  dropsUnnamed?: true
}

function columnRenameSplit(key: string, table: string): number | undefined {
  return key.startsWith(`${table}.`) && key.length > table.length + 1 ? table.length : undefined
}

function assertSqliteOptions(
  table: string,
  before: NormalizedTable,
  after: NormalizedTable,
  dialect: SQLDialect | undefined,
): void {
  if (dialect !== undefined) return
  for (const [option, label] of [
    ["strict", "STRICT"],
    ["withoutRowid", "WITHOUT ROWID"],
  ] as const) {
    if ((before[option] ?? false) === (after[option] ?? false)) continue
    throw new InvalidMigrationPlanError(
      `cannot change ${label} of table "${table}" without a dialect: SQLite has no ALTER for it. Use planMigration() with a sqliteDialect() instance, which rebuilds the table.`,
    )
  }
}

export function tableRefOf(key: string): TableRefNode {
  const { schema, name } = splitTableKey(key)
  return tableRef(name, undefined, schema)
}

function diffTable(
  name: string,
  before: NormalizedTable,
  after: NormalizedTable,
  columnRenames: Record<string, string> = {},
  typeMigrations: Record<string, ExpressionNode> = {},
  skipDestructive = false,
  dialect?: SQLDialect,
  backfills: Record<string, ExpressionNode> = {},
  /** The key the table has in the database; its keys are named after that. */
  was = name,
): TableDiff {
  // Pull out renames that target this table. The keys are
  // "table.col" — entries whose table prefix doesn't match get
  // ignored. After applying, the resolved pair is treated as
  // "existing column" for the structural diff (same name on both
  // sides), so column-attribute changes (NOT NULL, default, etc.)
  // still get ALTER actions even on the same migration that renames.
  const renameActions: AlterTableAction[] = []
  const renamedFrom = new Set<string>()
  const renamedTo = new Map<string, string>() // after-name → before-name
  for (const [key, target] of Object.entries(columnRenames)) {
    const at = columnRenameSplit(key, name)
    if (at === undefined) continue
    const fromCol = key.slice(at + 1)
    if (!fromCol) continue
    if (!before.columns[fromCol]) continue // old column doesn't exist
    if (!after.columns[target]) continue // new column doesn't exist
    if (after.columns[fromCol]) continue // ambiguous — skip silently
    renameActions.push({ kind: "rename_column", from: fromCol, to: target })
    renamedFrom.add(fromCol)
    renamedTo.set(target, fromCol)
  }

  const beforeCols = new Set(Object.keys(before.columns))
  const afterCols = new Set(Object.keys(after.columns))

  const added = [...afterCols].filter((c) => !beforeCols.has(c) && !renamedTo.has(c))
  const removed = [...beforeCols].filter((c) => !afterCols.has(c) && !renamedFrom.has(c))
  const shared = [...afterCols].filter((c) => beforeCols.has(c) && !renamedTo.has(c))

  assertSqliteOptions(name, before, after, dialect)
  const removedKeys =
    dialect === "sqlite" ? [] : derivedConstraints(was, before.columns, removed, dialect)
  const keyActions: AlterTableAction[] = removedKeys.map((c): AlterTableAction => ({
    kind: "drop_constraint",
    name: c.name!,
  }))
  const columnActions: AlterTableAction[] = removed.map((c): AlterTableAction => {
    const renameCandidates = added.filter((a) =>
      sameType(before.columns[c]!._def, after.columns[a]!._def, dialect ?? "pg"),
    )
    return {
      kind: "drop_column",
      column: c,
      ...(renameCandidates.length === 0 ? {} : { renameCandidates }),
    }
  })

  const additiveActions: AlterTableAction[] = [...renameActions]
  const keepNarrowing = (a: AlterTableAction): boolean =>
    !(
      skipDestructive &&
      a.kind === "alter_column" &&
      a.set.type === "set_data_type" &&
      a.set.narrowing === true
    )
  const backfillNodes: DDLNode[] = []
  const identityNodes: DDLNode[] = []
  const backfillActions: AlterTableAction[] = []
  for (const c of added) {
    const def = after.columns[c]!._def
    const column = columnDefinitionFromBuilder(c, after.columns[c]!)
    if (needsBackfill(def)) {
      const value = backfills[`${name}.${c}`]
      if (value === undefined) {
        throw new InvalidMigrationPlanError(
          `"${name}"."${c}" is NOT NULL with no default; add .defaultTo() or a backfill: { "${name}.${c}": sql\`…\` }`,
        )
      }
      if (dialect === "sqlite") {
        column.defaultTo = value
      } else {
        delete column.notNull
        backfillNodes.push({
          type: "backfill_column",
          table: tableRefOf(name),
          column: c,
          value,
        })
        backfillActions.push({
          kind: "alter_column",
          column: c,
          set: { type: "set_not_null" },
          definition: column,
        })
      }
    }
    additiveActions.push({ kind: "add_column", column })
  }
  // Shared columns (no rename involved): straight attribute diff.
  // `typeMigrations` keys on `"<table>.<column>"`; look the entry up
  // under the post-rename column name (which is also the shared name).
  for (const c of shared) {
    additiveActions.push(
      ...alterActionsForColumn(
        c,
        before.columns[c]!._def,
        after.columns[c]!._def,
        typeMigrations[`${name}.${c}`],
        dialect,
        name,
        identityNodes,
      ),
    )
  }
  if (dialect === "mysql") {
    for (const c of shared) {
      if (before.columns[c]!._def.comment !== after.columns[c]!._def.comment) {
        additiveActions.push({
          kind: "alter_column",
          column: c,
          set: { type: "set_comment" },
          definition: columnDefinitionFromBuilder(c, after.columns[c]!),
        })
      }
    }
  }
  // Renamed columns: attribute diff uses the before-column's def
  // and the after-column's def under the new name. Emit ALTER
  // actions with the new column name (post-rename).
  for (const [newName, oldName] of renamedTo) {
    additiveActions.push(
      ...alterActionsForColumn(
        newName,
        before.columns[oldName]!._def,
        after.columns[newName]!._def,
        typeMigrations[`${name}.${newName}`],
        dialect,
        name,
        identityNodes,
      ),
    )
  }

  // Table-level constraints: compare by canonical signature. Anything
  // in `before` but not in `after` is dropped; anything in `after` but
  // not in `before` is added. Mutations surface as drop+add of the
  // same-named constraint; unnamed constraints are matched purely by
  // their body (see `signConstraint`). Splitting additions vs. drops
  // keeps them on either side of the destructive gate.
  const derivedBefore = derivedConstraints(was, before.columns, shared, dialect)
  const derivedAfter = derivedConstraints(name, after.columns, shared, dialect)
  // A renamed column keeps the keys it has on both sides.
  for (const [newName, oldName] of renamedTo) {
    const old = derivedConstraints(was, before.columns, [oldName], dialect)
    const next = derivedConstraints(name, after.columns, [newName], dialect)
    derivedBefore.push(...old.filter((k) => next.every((n) => n.type !== k.type)))
    derivedAfter.push(...next.filter((k) => old.every((o) => o.type !== k.type)))
  }
  const { dropped, addedConstraints } = diffConstraints(
    before.constraints,
    after.constraints,
    derivedBefore,
    derivedAfter,
  )
  const listedNames = new Set(
    [...derivedBefore, ...derivedAfter].filter((n) => oneOfNodes.has(n)).map((n) => n.name),
  )
  const relaxedDrops: AlterTableAction[] = []
  const trailingActions: AlterTableAction[] = []
  const skippedDrops = new Set<string>()
  let dropsUnnamed = false
  for (const c of dropped) {
    if (c.name === undefined) {
      if (skipDestructive) continue
      if (dialect === "sqlite") {
        dropsUnnamed = true
        continue
      }
      throw new InvalidMigrationPlanError(
        `cannot drop unnamed constraint on table "${name}" (${signConstraint(c)}): ` +
          `DROP CONSTRAINT needs a name — give the constraint a \`name\` in the "before" schema`,
      )
    }
    if (listedNames.has(c.name))
      relaxedDrops.push({ kind: "drop_constraint", name: c.name, relax: true })
    else keyActions.push({ kind: "drop_constraint", name: c.name })
  }
  if (skipDestructive) {
    for (const c of dropped) {
      if (c.name !== undefined && !listedNames.has(c.name)) skippedDrops.add(c.name)
    }
  }
  for (const c of addedConstraints) {
    if (c.name !== undefined && skippedDrops.has(c.name)) continue
    const action: AlterTableAction = { kind: "add_constraint", constraint: c }
    if (c.type === "fk_constraint" && derivedNodes.has(c)) trailingActions.push(action)
    else additiveActions.push(action)
  }

  // Index delta. Key indexes by name (they're required-named). Bodies
  // are compared via canonical signature, so a column-set or `unique`
  // flag change surfaces as DROP + CREATE of the same name.
  const indexDelta = diffIndexes(name, before.indexes, after.indexes)
  for (let i = additiveActions.length - 1; i >= 0; i--) {
    if (!keepNarrowing(additiveActions[i]!)) additiveActions.splice(i, 1)
  }

  const result: TableDiff = {
    dropKeys: [],
    dropColumns: [],
    additive: [],
    trailing: [],
    renamedTo,
    removed,
    ...(dropsUnnamed ? { dropsUnnamed: true } : {}),
  }
  if (trailingActions.length > 0) {
    result.trailing.push({
      type: "alter_table",
      table: tableRefOf(name),
      actions: trailingActions,
    } satisfies AlterTableNode)
  }
  if (keyActions.length > 0) {
    result.dropKeys.push({
      type: "alter_table",
      table: tableRefOf(name),
      actions: keyActions,
    } satisfies AlterTableNode)
  }
  if (relaxedDrops.length > 0) {
    result.additive.unshift({
      type: "alter_table",
      table: tableRefOf(name),
      actions: relaxedDrops,
    } satisfies AlterTableNode)
  }
  for (const n of indexDelta.dropped) result.dropKeys.push(n)
  if (columnActions.length > 0) {
    result.dropColumns.push({
      type: "alter_table",
      table: tableRefOf(name),
      actions: columnActions,
    } satisfies AlterTableNode)
  }
  if (additiveActions.length > 0) {
    result.additive.push({
      type: "alter_table",
      table: tableRefOf(name),
      actions: additiveActions,
    } satisfies AlterTableNode)
  }
  result.additive.push(...backfillNodes)
  if (backfillActions.length > 0) {
    result.additive.push({
      type: "alter_table",
      table: tableRefOf(name),
      actions: backfillActions,
    } satisfies AlterTableNode)
  }
  result.additive.push(...identityNodes.filter((n) => !(skipDestructive && isDestructive(n))))
  for (const n of indexDelta.added) result.additive.push(n)

  // ── COMMENT ON diff for the shared table ──────────────────────
  // Comment changes never qualify as destructive — they're metadata
  // only — so they always land on the additive side.
  for (const n of commentNodesForTable(name, before, after, dialect)) result.additive.push(n)
  return result
}

/**
 * Compute the {@link CommentNode}s needed to bring the comment state
 * of a single table from `before` to `after`. Handles both the
 * table-level comment and per-column comments (only for columns that
 * appear in both before and after — added/removed columns carry their
 * comments through the create/alter column path on MySQL and through
 * a follow-up CommentNode on PG via the "created table" branch).
 *
 * Passing `before === undefined` switches the function into "freshly
 * created table" mode: every non-empty comment in `after` is emitted
 * as a CommentNode.
 *
 * Returns `[]` when the comment state already matches — including
 * "both sides unset," "both sides equal," and "MySQL inline-only
 * column comments without a table change" (the inline form lives on
 * `ColumnDefinitionNode.comment` instead, handled at print time).
 */
function commentTarget(key: string): { tableName: string; schema?: string } {
  const { schema, name } = splitTableKey(key)
  return schema === undefined ? { tableName: name } : { tableName: name, schema }
}

function commentNodesForTable(
  name: string,
  before: NormalizedTable | undefined,
  after: NormalizedTable,
  dialect?: SQLDialect,
): CommentNode[] {
  if (dialect === "sqlite") return []
  const out: CommentNode[] = []
  // Table-level comment.
  const beforeTableComment = before?.comment
  const afterTableComment = after.comment
  if (beforeTableComment !== afterTableComment) {
    out.push({
      type: "comment_on",
      target: "table",
      ...commentTarget(name),
      comment: afterTableComment ?? null,
      ...(beforeTableComment === undefined ? {} : { replaces: true }),
    })
  }
  if (dialect === "mysql") return out

  // Per-column comments. On the create path (before === undefined) we
  // emit a CommentNode for every column that has a non-empty comment.
  // On the alter path we only emit when the value changed; columns that
  // exist on only one side are out of scope here (their comment travels
  // with the add/drop column action's column definition).
  if (before === undefined) {
    for (const [col, builder] of Object.entries(after.columns)) {
      const c = builder._def.comment
      if (c !== undefined) {
        out.push({
          type: "comment_on",
          target: "column",
          ...commentTarget(name),
          columnName: col,
          comment: c,
        })
      }
    }
    return out
  }

  for (const [col, builder] of Object.entries(after.columns)) {
    const beforeBuilder = before.columns[col]
    if (!beforeBuilder) continue // added column — comment travels with the add_column action
    const beforeComment = beforeBuilder._def.comment
    const afterComment = builder._def.comment
    if (beforeComment !== afterComment) {
      out.push({
        type: "comment_on",
        target: "column",
        ...commentTarget(name),
        columnName: col,
        comment: afterComment ?? null,
        ...(beforeComment === undefined ? {} : { replaces: true }),
      })
    }
  }
  return out
}

// ── Index diff / materialization ──────────────────────────────────────

function diffIndexes(
  table: string,
  before: readonly IndexDef[] | undefined,
  after: readonly IndexDef[] | undefined,
): { dropped: DropIndexNode[]; added: CreateIndexNode[] } {
  const beforeMap = new Map<string, IndexDef>()
  for (const idx of before ?? []) beforeMap.set(idx.name, idx)
  const afterMap = new Map<string, IndexDef>()
  for (const idx of after ?? []) afterMap.set(idx.name, idx)

  const dropped: DropIndexNode[] = []
  const added: CreateIndexNode[] = []

  for (const [name, idx] of beforeMap) {
    const matched = afterMap.get(name)
    if (!matched) {
      dropped.push(dropIndexNode(table, name))
      continue
    }
    if (signIndex(idx) !== signIndex(matched)) {
      dropped.push(dropIndexNode(table, name))
      added.push(createIndexFromDef(table, matched))
    }
  }
  for (const [name, idx] of afterMap) {
    if (!beforeMap.has(name)) {
      added.push(createIndexFromDef(table, idx))
    }
  }
  return { dropped, added }
}

/**
 * Canonical signature for an {@link IndexDef}. Drives "did this index
 * change" detection in the diff. The signature captures everything the
 * DDL printer would observe: columns (with directions), unique flag,
 * index method, and partial predicate body.
 */
function signIndex(idx: IndexDef): string {
  const cols = createIndexFromDef("", idx)
    .columns.map((c) => JSON.stringify(c))
    .join(",")
  const unique = idx.unique ? "u" : ""
  const using = idx.using ?? ""
  const include = (idx.include ?? []).join(",")
  const withOptions = JSON.stringify(
    Object.entries(idx.with ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)),
  )
  const where =
    idx.where === undefined
      ? ""
      : typeof idx.where === "string"
        ? `w:${idx.where}`
        : `w:${JSON.stringify((idx.where as unknown as { node: ExpressionNode }).node)}`
  return `${cols}|${include}|${unique}|${using}|${withOptions}|${where}${liveDefs.has(idx) ? "|live" : ""}`
}

export function dropIndexNode(tableKey: string, name: string): DropIndexNode {
  const { schema, name: table } = splitTableKey(tableKey)
  return {
    type: "drop_index",
    name,
    table,
    ...(schema === undefined ? {} : { schema }),
    ifExists: true,
  }
}

export function createIndexFromDef(tableKey: string, idx: IndexDef): CreateIndexNode {
  const { schema, name: table } = splitTableKey(tableKey)
  const columns = idx.columns.map((c): IndexColumnNode => {
    if (typeof c === "string") return { column: c }
    const out: IndexColumnNode = {}
    if (c.column !== undefined) out.column = c.column
    if (c.expression !== undefined) {
      const node = (c.expression as unknown as { node?: ExpressionNode }).node
      out.expression = node ?? { type: "raw", sql: String(c.expression), params: [] }
    }
    if (c.direction !== undefined) out.direction = c.direction.toUpperCase() as "ASC" | "DESC"
    if (c.nulls !== undefined) out.nulls = c.nulls
    if (c.opclass !== undefined) out.opclass = c.opclass
    if (c.collate !== undefined) out.collate = c.collate
    if (c.prefix !== undefined) out.prefix = c.prefix
    return out
  })
  const node: CreateIndexNode = {
    type: "create_index",
    name: idx.name,
    table,
    ...(schema === undefined ? {} : { schema }),
    columns,
  }
  if (idx.unique) node.unique = true
  if (idx.include !== undefined && idx.include.length > 0) node.include = [...idx.include]
  if (idx.using !== undefined) node.using = idx.using
  if (idx.with !== undefined && Object.keys(idx.with).length > 0) node.with = { ...idx.with }
  if (idx.where !== undefined) {
    const resolved = resolveCheckExpression(idx.where)
    node.where = resolved.node ?? { type: "raw", sql: resolved.sql, params: [] }
  }
  return node
}

function assertColumnTypes(dialect: SQLDialect, tables: Record<string, NormalizedTable>): void {
  for (const table of Object.values(tables)) {
    for (const column of Object.values(table.columns)) {
      const def = column._def
      if (def.dialectTypes !== undefined) mapColumnType(dialect, def.dataType, def.dialectTypes)
      else mapColumnType(dialect, def.dataType)
    }
  }
}

function typeChanged(
  before: ColumnDef,
  after: ColumnDef,
  dialect: SQLDialect | undefined,
): boolean {
  const own = before.dialectTypes
  const next = after.dialectTypes
  if (own === undefined && next === undefined) {
    if (dialect === "sqlite") {
      const typeOf = (def: ColumnDef): string =>
        mapColumnType(dialect, def.dataType, undefined, shapeOf(def)).type.toLowerCase()
      return typeOf(before) !== typeOf(after)
    }
    if (before.dataType !== after.dataType) return true
    return (
      dialect === "mysql" &&
      mapColumnType(dialect, before.dataType, undefined, shapeOf(before)).type !==
        mapColumnType(dialect, after.dataType, undefined, shapeOf(after)).type
    )
  }
  if (dialect === undefined) {
    const names = ["pg", "mysql", "sqlite", "mssql"] as const
    return names.some((d) =>
      (own ?? next)![d] !== undefined || next?.[d] !== undefined
        ? (own === undefined ? before.dataType : own[d]) !==
          (next === undefined ? after.dataType : next[d])
        : false,
    )
  }
  return (
    mapColumnType(dialect, before.dataType, before.dialectTypes, shapeOf(before)).type !==
    mapColumnType(dialect, after.dataType, after.dialectTypes, shapeOf(after)).type
  )
}

const SERIAL_TYPE = /^(small|big)?serial$/i
const SERIAL_BASE: Record<string, string> = {
  serial: "integer",
  bigserial: "bigint",
  smallserial: "smallint",
  int: "integer",
  int4: "integer",
  int8: "bigint",
  int2: "smallint",
}

function integerBase(def: ColumnDef): string {
  const type = def.dataType.trim().toLowerCase()
  return SERIAL_BASE[type] ?? type
}

function nextvalOf(def: ColumnDef): string | undefined {
  const node = def.defaultExpression
  if (node?.type !== "raw") return undefined
  return /^nextval\('(.+)'::regclass\)$/i.exec(node.sql.trim())?.[1]
}

function isSerialColumn(def: ColumnDef): boolean {
  return (
    def.identity === undefined && (SERIAL_TYPE.test(def.dataType) || nextvalOf(def) !== undefined)
  )
}

function splitQualified(name: string): { name: string; schema?: string } {
  const parts: string[] = []
  let current = ""
  let quoted = false
  for (let i = 0; i < name.length; i++) {
    const ch = name[i]!
    if (ch === '"') {
      if (quoted && name[i + 1] === '"') {
        current += '"'
        i++
      } else quoted = !quoted
    } else if (ch === "." && !quoted) {
      parts.push(current)
      current = ""
    } else current += ch
  }
  parts.push(current)
  const last = parts.pop()!
  return parts.length === 0 ? { name: last } : { name: last, schema: parts.join(".") }
}

/**
 * The steps that change a column between serial, identity and plain, in the order PostgreSQL
 * needs. Returns whether the generic default handling must be skipped because the steps drop the
 * serial's default themselves.
 */
function identitySteps(
  table: string,
  column: string,
  before: ColumnDef,
  after: ColumnDef,
  dialect: SQLDialect | undefined,
  follow: DDLNode[],
): boolean {
  const target = `"${table}"."${column}"`
  const serial = isSerialColumn(before)
  if (after.identity === undefined) {
    if (before.identity === undefined) return false
    if (isSerialColumn(after) || SERIAL_TYPE.test(after.dataType)) {
      throw new InvalidMigrationPlanError(
        `cannot turn the identity column ${target} into a serial column: declare it with generatedAlwaysAsIdentity() or generatedByDefaultAsIdentity() to keep the identity`,
      )
    }
    if (dialect === "mssql") {
      throw new InvalidMigrationPlanError(
        `cannot remove the IDENTITY of ${target} on mssql: rebuild the table`,
      )
    }
    follow.push(alterColumn(table, column, { type: "drop_identity" }))
    return false
  }
  if (before.identity !== undefined) {
    if (before.identity.kind !== after.identity.kind) {
      if (dialect === "mssql") {
        throw new InvalidMigrationPlanError(
          `cannot change the identity kind of ${target} on mssql: rebuild the table`,
        )
      }
      follow.push(alterColumn(table, column, { type: "set_identity", kind: after.identity.kind }))
    }
    return false
  }
  if (dialect === "mssql") {
    const { startWith = 1, incrementBy = 1 } = after.identity.options
    if (!serial || BigInt(startWith) !== 1n || BigInt(incrementBy) !== 1n) {
      throw new InvalidMigrationPlanError(
        `cannot add or change the IDENTITY of ${target} on mssql: rebuild the table`,
      )
    }
    return true
  }
  if (serial) {
    const sequence = splitQualified(nextvalOf(before) ?? `${table}_${column}_seq`)
    follow.push(
      alterColumn(table, column, { type: "drop_default" }),
      {
        type: "drop_sequence",
        name: sequence.name,
        ...(sequence.schema === undefined ? {} : { schema: sequence.schema }),
        ifExists: true,
        ownedByIdentity: true,
      },
      alterColumn(table, column, { type: "add_identity", identity: after.identity }),
      {
        type: "reset_identity",
        table: tableRefOf(table),
        column,
        options: after.identity.options,
      },
    )
    return true
  }
  follow.push(alterColumn(table, column, { type: "add_identity", identity: after.identity }), {
    type: "reset_identity",
    table: tableRefOf(table),
    column,
    options: after.identity.options,
  })
  return false
}

function alterColumn(table: string, column: string, set: AlterColumnSet): AlterTableNode {
  return {
    type: "alter_table",
    table: tableRefOf(table),
    actions: [{ kind: "alter_column", column, set }],
  }
}

export function shapeOf(def: ColumnDef): ColumnShape {
  return {
    ...(def.oneOf === undefined ? {} : { oneOf: def.oneOf }),
    ...(def.enumName === undefined ? {} : { enumName: def.enumName }),
  }
}

function alterActionsForColumn(
  name: string,
  before: ColumnDef,
  after: ColumnDef,
  typeMigration: ExpressionNode | undefined,
  dialect: SQLDialect | undefined,
  table: string,
  follow: DDLNode[],
): AlterTableAction[] {
  const actions: AlterTableAction[] = []
  const definition = columnDefinitionFromDef(name, after)
  const fromSerial = identitySteps(table, name, before, after, dialect, follow)
  const typeDiffers = fromSerial
    ? integerBase(before) !== integerBase(after)
    : typeChanged(before, after, dialect)
  if (typeDiffers) {
    actions.push({
      kind: "alter_column",
      column: name,
      set: {
        type: "set_data_type",
        dataType: after.dataType,
        ...(after.dialectTypes === undefined ? {} : { dialectTypes: after.dialectTypes }),
        ...(typeMigration ? { using: typeMigration } : {}),
        notNull: after.isNotNull,
        ...(narrowsType(before.dataType, after.dataType) ||
        (dialect === "sqlite" && typeMigration === undefined && rewritesText(before, after))
          ? { narrowing: true }
          : {}),
        ...((dialect ?? "pg") === "pg" && typeMigration === undefined && widensType(before, after)
          ? { widening: true }
          : {}),
      },
      definition,
    })
  }
  if (before.isNotNull !== after.isNotNull) {
    actions.push({
      kind: "alter_column",
      column: name,
      set: after.isNotNull ? { type: "set_not_null" } : { type: "drop_not_null" },
      definition,
    })
  }
  if (fromSerial) return actions
  if (before.hasDefault && !after.hasDefault) {
    actions.push({ kind: "alter_column", column: name, set: { type: "drop_default" }, definition })
  } else if (after.hasDefault) {
    const next = defaultNodeFromDef(after)
    if (next !== undefined && canonicalJson(next) !== canonicalJson(defaultNodeFromDef(before))) {
      actions.push({
        kind: "alter_column",
        column: name,
        set: { type: "set_default", value: next },
        definition,
      })
    }
  }
  return actions
}

const INTEGER_RANK: Record<string, number> = {
  tinyint: 1,
  smallint: 2,
  int2: 2,
  integer: 3,
  int: 3,
  int4: 3,
  serial: 3,
  bigint: 4,
  int8: 4,
  bigserial: 4,
}

function needsBackfill(def: ColumnDef): boolean {
  return (
    def.isNotNull &&
    !def.hasDefault &&
    !def.isPrimaryKey &&
    !def.isGenerated &&
    def.generated === undefined &&
    def.identity === undefined &&
    !/serial$/i.test(def.dataType)
  )
}

function parseType(type: string): { base: string; args: number[] } {
  const m = /^\s*([a-z0-9_ ]+?)\s*(?:\(([^)]*)\))?\s*$/i.exec(type)
  if (!m) return { base: type.trim().toLowerCase(), args: [] }
  const args = (m[2] ?? "")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n))
  return { base: m[1]!.toLowerCase(), args }
}

const TYPE_ALIASES: Record<string, string> = {
  ...SERIAL_BASE,
  "character varying": "varchar",
  character: "char",
  bool: "boolean",
  "tinyint(1)": "boolean",
  decimal: "numeric",
  float4: "real",
  float8: "double precision",
  "timestamp without time zone": "timestamp",
  "timestamp with time zone": "timestamptz",
  "time without time zone": "time",
}

function printedType(def: ColumnDef, dialect: SQLDialect): string {
  try {
    return mapColumnType(dialect, def.dataType, def.dialectTypes, shapeOf(def)).type
  } catch {
    // A live column of a type this dialect does not print, such as an "interval" on SQLite.
    return def.dialectTypes?.[dialect] ?? def.dataType
  }
}

function comparableType(def: ColumnDef, dialect: SQLDialect): string {
  const own = printedType(def, dialect)
  const { base, args } = parseType(own)
  const name = TYPE_ALIASES[own.toLowerCase()] ?? TYPE_ALIASES[base] ?? base
  return own.includes("(") ? `${name}(${args.join(",")})` : name
}

/** Whether a column could be the other one under a new name. */
export function sameType(before: ColumnDef, after: ColumnDef, dialect: SQLDialect): boolean {
  return comparableType(before, dialect) === comparableType(after, dialect)
}

/** The type changes PostgreSQL makes without rewriting the table: a varchar that takes more. */
function widensType(before: ColumnDef, after: ColumnDef): boolean {
  const lengthOf = (def: ColumnDef): number | undefined => {
    const type = comparableType(def, "pg")
    if (type === "text" || type === "varchar") return Infinity
    const length = /^varchar\((\d+)\)$/.exec(type)?.[1]
    return length === undefined ? undefined : Number(length)
  }
  const from = lengthOf(before)
  const to = lengthOf(after)
  return from !== undefined && to !== undefined && to >= from
}

/** SQLite stores the text '007' as the number 7 once its column has a numeric affinity. */
function rewritesText(before: ColumnDef, after: ColumnDef): boolean {
  const typeOf = (def: ColumnDef): string =>
    mapColumnType("sqlite", def.dataType, def.dialectTypes, shapeOf(def)).type
  const isText = (type: string): boolean => !/int/i.test(type) && /char|clob|text/i.test(type)
  const next = typeOf(after)
  return isText(typeOf(before)) && !isText(next) && (/int/i.test(next) || !/blob/i.test(next))
}

/** True only when the move from `from` to `to` can certainly refuse or truncate stored values. */
function narrowsType(from: string, to: string): boolean {
  const a = parseType(from)
  const b = parseType(to)
  const ia = INTEGER_RANK[a.base]
  const ib = INTEGER_RANK[b.base]
  if (ia !== undefined && ib !== undefined) return ib < ia
  const chars = new Set(["varchar", "character varying", "char", "character", "nvarchar", "nchar"])
  const aChar = chars.has(a.base) || a.base === "text"
  const bChar = chars.has(b.base) || b.base === "text"
  if (aChar && bChar) {
    const la = a.base === "text" || a.args[0] === undefined ? Infinity : a.args[0]
    const lb = b.base === "text" || b.args[0] === undefined ? Infinity : b.args[0]
    return lb < la
  }
  if (["numeric", "decimal"].includes(a.base) && ["numeric", "decimal"].includes(b.base)) {
    const pa = a.args[0] ?? Infinity
    const pb = b.args[0] ?? Infinity
    const sa = a.args[1] ?? 0
    const sb = b.args[1] ?? 0
    return pb < pa || sb < sa
  }
  return false
}

export function defaultNodeFromDef(def: ColumnDef): ExpressionNode | undefined {
  if (def.defaultExpression !== undefined) return def.defaultExpression
  if (def.hasDefault && def.defaultValue !== undefined) {
    const v = def.defaultValue
    if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      return { type: "literal", value: v }
    }
    if (typeof v === "bigint") return { type: "raw", sql: String(v), params: [] }
    if (/^jsonb?$/.test(def.dataType) && isPlainJson(v)) {
      return { type: "literal", value: JSON.stringify(v) }
    }
    const list = Array.isArray(v) ? arrayDefault(v) : undefined
    if (list !== undefined) return list
    throw new InvalidSchemaError(
      `defaultTo(): a ${v instanceof Date ? "Date" : typeof v} cannot be printed as the default of a "${def.dataType}" column; write it as SQL, .defaultTo(sql\`...\`), or use .$defaultFn()`,
    )
  }
  return undefined
}

function isPlainJson(value: unknown): value is object {
  return typeof value === "object" && value !== null && !(value instanceof Date)
}

function arrayDefault(values: readonly unknown[]): ExpressionNode | undefined {
  const text = arrayLiteral(values)
  return text === undefined
    ? undefined
    : { type: "raw", sql: quoteStringLiteral(text, "pg"), params: [] }
}

function arrayLiteral(values: readonly unknown[]): string | undefined {
  const parts: string[] = []
  for (const v of values) {
    if (Array.isArray(v)) {
      const nested = arrayLiteral(v)
      if (nested === undefined) return undefined
      parts.push(nested)
    } else if (v === null) parts.push("NULL")
    else if (typeof v === "string") parts.push(`"${v.replace(/[\\"]/g, "\\$&")}"`)
    else if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") {
      parts.push(String(v))
    } else return undefined
  }
  return `{${parts.join(",")}}`
}

// ── Column builder → AST ──

export function columnDefinitionFromBuilder(
  name: string,
  builder: ColumnBuilder<any, any, any>,
): ColumnDefinitionNode {
  return columnDefinitionFromDef(name, builder._def)
}

function columnDefinitionFromDef(name: string, def: ColumnDef): ColumnDefinitionNode {
  const node: ColumnDefinitionNode = {
    type: "column_definition",
    name,
    dataType: def.dataType,
  }
  if (def.dialectTypes !== undefined) node.dialectTypes = { ...def.dialectTypes }
  if (def.oneOf !== undefined) node.oneOf = [...def.oneOf]
  if (def.enumName !== undefined) node.enumName = def.enumName
  if (def.isNotNull) node.notNull = true
  if (def.isPrimaryKey) node.primaryKey = true
  if (def.isUnique) node.unique = true
  if (def.uniqueNullsNotDistinct) node.uniqueNullsNotDistinct = true
  if (def.identity)
    node.identity = { kind: def.identity.kind, options: { ...def.identity.options } }
  if (def.references) {
    const { schema, name } = splitTableKey(def.references.table)
    node.references = {
      ...def.references,
      table: name,
      ...(schema === undefined ? {} : { schema }),
    }
  }
  if (def.check) {
    // Prefer a pre-built Expression node if the caller used `sql\`...\``;
    // fall back to raw SQL (authored, not user-supplied) when the builder
    // was called with a string.
    node.check = def.check.node ?? {
      type: "raw",
      sql: def.check.sql,
      params: def.check.params ? [...def.check.params] : [],
    }
    if (def.check.name !== undefined) node.checkName = def.check.name
  }
  // Default value: prefer the expression form when both are set (the
  // builder writes one OR the other, so "both set" doesn't actually
  // happen — the check is defensive). Literals go through `literal`
  // nodes so the printer quotes / escapes them the same way it does
  // for value expressions elsewhere; `LiteralNode.value` is narrow
  // (string | number | boolean | null) so anything else falls
  // through to a parameterised expression default.
  const defaultNode = defaultNodeFromDef(def)
  if (defaultNode !== undefined) node.defaultTo = defaultNode
  // Generated column: carry the expression node + stored flag through.
  if (def.generated) {
    node.generatedAs =
      def.generated.stored === undefined
        ? { expression: def.generated.expression }
        : { expression: def.generated.expression, stored: def.generated.stored }
  }
  // Per-column comment. The MySQL DDL printer reads this inline inside
  // `CREATE TABLE`; the PG printer leaves it out of `CREATE TABLE` and
  // the diff engine emits a follow-up CommentNode in its place (see
  // commentNodesForTable). Setting the field on both paths is fine —
  // the inline-vs-standalone choice happens at print time.
  if (def.comment !== undefined) node.comment = def.comment
  return node
}

export function createTableFromSchema(name: string, table: NormalizedTable): CreateTableNode {
  return {
    type: "create_table",
    table: tableRefOf(name),
    columns: Object.entries(table.columns).map(([colName, builder]) =>
      columnDefinitionFromBuilder(colName, builder),
    ),
    constraints: materializeConstraints(table.constraints),
    ...(table.strict ? { strict: true } : {}),
    ...(table.withoutRowid ? { withoutRowid: true } : {}),
  }
}

// ── Constraint materialization & diff ─────────────────────────────────

/**
 * Lower a public {@link TableConstraints} value into the array of AST
 * constraint nodes that `CreateTableNode.constraints` and
 * `AlterTableAction.add_constraint` speak. Kept as a pure function so
 * both the "create a fresh table" and "alter a shared table" paths
 * share one rendering.
 */
export function materializeConstraints(
  constraints: TableConstraints | undefined,
): TableConstraintNode[] {
  if (!constraints) return []
  const out: TableConstraintNode[] = []
  const push = (def: object, node: TableConstraintNode): void => {
    if (liveDefs.has(def)) liveNodes.add(node)
    out.push(node)
  }
  if (constraints.primaryKey !== undefined) {
    push(constraints.primaryKey, materializePrimaryKey(constraints.primaryKey))
  }
  for (const u of constraints.uniques ?? []) push(u, materializeUnique(u))
  for (const c of constraints.checks ?? []) push(c, materializeCheck(c))
  for (const fk of constraints.foreignKeys ?? []) push(fk, materializeForeignKey(fk))
  for (const ex of constraints.excludes ?? []) push(ex, materializeExclude(ex))
  return out
}

const liveDefs = new WeakSet<object>()
const liveNodes = new WeakSet<object>()

/**
 * Tag a constraint or index definition as read back from a live database. Same-named
 * constraints and indexes are otherwise taken to be the same thing; a tagged one is not equal
 * to the schema's, so the diff drops it and adds the schema's.
 */
export function markLive<T extends object>(def: T): T {
  liveDefs.add(def)
  return def
}

export const isMarkedLive = (def: object): boolean => liveDefs.has(def)

function materializePrimaryKey(def: PrimaryKeyDef): TableConstraintNode {
  const { name, columns } = normalizeKeyDef(def)
  return name === undefined
    ? { type: "pk_constraint", columns }
    : { type: "pk_constraint", name, columns }
}

function materializeUnique(def: UniqueDef): TableConstraintNode {
  const { name, columns, nullsNotDistinct } = normalizeUniqueDef(def)
  const out: UniqueConstraintNode = { type: "unique_constraint", columns }
  if (name !== undefined) out.name = name
  if (nullsNotDistinct) out.nullsNotDistinct = true
  return out
}

function materializeCheck(def: CheckDef): TableConstraintNode {
  const resolved = resolveCheckExpression(def.expression)
  const expression = resolved.node ?? ({ type: "raw", sql: resolved.sql, params: [] } as const)
  return def.name === undefined
    ? { type: "check_constraint", expression }
    : { type: "check_constraint", name: def.name, expression }
}

function materializeForeignKey(def: ForeignKeyDef): TableConstraintNode {
  const target = splitTableKey(def.references.table)
  const references = {
    table: target.name,
    ...(target.schema === undefined ? {} : { schema: target.schema }),
    columns: [...def.references.columns],
    onDelete: def.onDelete,
    onUpdate: def.onUpdate,
  }
  const base = { type: "fk_constraint" as const, columns: [...def.columns], references }
  return def.name === undefined ? base : { ...base, name: def.name }
}

/**
 * Lower an {@link ExcludeDef} to an {@link ExcludeConstraintNode}.
 * Each element's `expr` is resolved to an {@link ExpressionNode} —
 * bare column names lower to a `column_ref`; pre-built sumak
 * `Expression<T>` values keep their AST node verbatim so the printer's
 * dialect-aware quoting still applies. Method and where clauses are
 * carried through unchanged.
 */
function materializeExclude(def: ExcludeDef): ExcludeConstraintNode {
  const norm = normalizeExcludeDef(def)
  const elements = norm.elements.map((e) => {
    const expr: ExpressionNode =
      typeof e.expr === "string"
        ? { type: "column_ref", column: e.expr }
        : (e.expr as unknown as { node: ExpressionNode }).node
    return { expr, operator: e.operator }
  })
  const out: ExcludeConstraintNode = { type: "exclude_constraint", elements }
  if (norm.name !== undefined) out.name = norm.name
  if (norm.method !== undefined) out.method = norm.method
  if (norm.where !== undefined) {
    const resolved = resolveCheckExpression(norm.where)
    out.where = resolved.node ?? { type: "raw", sql: resolved.sql, params: [] }
  }
  return out
}

/**
 * Deep-compare two constraint sets and split the delta into "to drop"
 * and "to add". We key each constraint by a canonical signature; any
 * rename, column-set edit, or CHECK body change manifests as
 * drop-by-name + add-with-new-signature.
 */
function diffConstraints(
  before: TableConstraints | undefined,
  after: TableConstraints | undefined,
  beforeDerived: readonly TableConstraintNode[] = [],
  afterDerived: readonly TableConstraintNode[] = [],
): { dropped: TableConstraintNode[]; addedConstraints: TableConstraintNode[] } {
  const beforeNodes = [...materializeConstraints(before), ...beforeDerived]
  const afterNodes = [...materializeConstraints(after), ...afterDerived]
  const beforeMap = new Map(beforeNodes.map((n) => [signConstraint(n), n]))
  const afterMap = new Map(afterNodes.map((n) => [signConstraint(n), n]))

  const dropped: TableConstraintNode[] = []
  const addedConstraints: TableConstraintNode[] = []
  for (const [sig, node] of beforeMap) {
    if (!afterMap.has(sig)) dropped.push(node)
  }
  for (const [sig, node] of afterMap) {
    if (!beforeMap.has(sig)) addedConstraints.push(node)
  }
  for (const d of dropped.slice()) {
    if (liveNodes.has(d)) continue
    const at = addedConstraints.findIndex(
      (a) =>
        !liveNodes.has(a) &&
        (derivedNodes.has(d) || derivedNodes.has(a)) &&
        (d.name === a.name || !(namedByColumn.has(d) || namedByColumn.has(a))) &&
        signConstraintBody(a, true) === signConstraintBody(d, true),
    )
    if (at === -1) continue
    addedConstraints.splice(at, 1)
    dropped.splice(dropped.indexOf(d), 1)
  }
  return { dropped, addedConstraints }
}

const derivedNodes = new WeakSet<object>()

/** The CHECKs a column gives a name of its own: another name is another constraint. */
const namedByColumn = new WeakSet<object>()

const oneOfNodes = new WeakSet<object>()

/** The values a column's CHECK holds it to on this dialect; MySQL has an ENUM, and PostgreSQL a named type for a `namedEnum`. */
function listedValues(
  def: ColumnDef,
  dialect: SQLDialect | undefined,
): readonly string[] | undefined {
  if (def.oneOf === undefined || dialect === "mysql") return undefined
  if (def.enumName !== undefined && (dialect === undefined || dialect === "pg")) return undefined
  return def.oneOf
}

/**
 * The constraints a column's own `.unique()`, `.check()` and `.references()` stand for, named
 * after the table and column unless `.check()` was given a name. A table-level constraint with the
 * same body is the same key.
 */
export function derivedConstraints(
  tableKey: string,
  columns: NormalizedTable["columns"],
  names: readonly string[],
  dialect?: SQLDialect,
): TableConstraintNode[] {
  const table = splitTableKey(tableKey).name
  const out: TableConstraintNode[] = []
  const push = (node: TableConstraintNode): void => {
    derivedNodes.add(node)
    out.push(node)
  }
  for (const column of names) {
    const def = columns[column]?._def
    if (!def) continue
    if (def.isUnique) {
      push({
        type: "unique_constraint",
        name: columnConstraintName(table, column, "unique"),
        columns: [column],
        ...(def.uniqueNullsNotDistinct ? { nullsNotDistinct: true } : {}),
      })
    }
    const listed = listedValues(def, dialect)
    if (listed !== undefined) {
      const node: TableConstraintNode = {
        type: "check_constraint",
        name: columnConstraintName(table, column, "check"),
        expression: oneOfExpression(column, listed),
      }
      oneOfNodes.add(node)
      push(node)
    }
    if (def.check) {
      const node: TableConstraintNode = {
        type: "check_constraint",
        name: def.check.name ?? columnConstraintName(table, column, "check"),
        expression: def.check.node ?? {
          type: "raw",
          sql: def.check.sql,
          params: def.check.params ? [...def.check.params] : [],
        },
      }
      if (def.check.name === undefined) push(node)
      else {
        namedByColumn.add(node)
        out.push(node)
      }
    }
    if (def.references) {
      push({
        type: "fk_constraint",
        name: columnConstraintName(table, column, "foreign_key"),
        columns: [column],
        references: {
          table: splitTableKey(def.references.table).name,
          ...(splitTableKey(def.references.table).schema === undefined
            ? {}
            : { schema: splitTableKey(def.references.table).schema! }),
          columns: [def.references.column],
          ...(def.references.onDelete ? { onDelete: def.references.onDelete } : {}),
          ...(def.references.onUpdate ? { onUpdate: def.references.onUpdate } : {}),
        },
      })
    }
  }
  return out
}

/**
 * Canonical signature used to match constraints across before/after.
 * Named constraints key on the name; unnamed ones key on their body so
 * a noop repeat is not double-counted. CHECK bodies are compared via
 * `JSON.stringify` on the expression node — good enough for diff.
 */
function signConstraint(node: TableConstraintNode): string {
  const sig = signConstraintBody(node)
  return liveNodes.has(node) ? `${sig}|live` : sig
}

function signConstraintBody(node: TableConstraintNode, ignoreName = false): string {
  if (node.name && !ignoreName && !derivedNodes.has(node)) {
    return `${node.type}:${node.name}|${signConstraintBody(node, true)}`
  }
  switch (node.type) {
    case "pk_constraint":
      return `pk:${node.columns.join(",")}`
    case "unique_constraint":
      return `unique:${node.columns.join(",")}${node.nullsNotDistinct ? "|nnd" : ""}`
    case "check_constraint":
      return `check:${JSON.stringify(node.expression)}`
    case "fk_constraint":
      return `fk:${node.columns.join(",")}->${node.references.schema === undefined ? "" : `${node.references.schema}.`}${node.references.table}(${node.references.columns.join(",")})|${node.references.onDelete ?? "NO ACTION"}|${node.references.onUpdate ?? "NO ACTION"}`
    case "exclude_constraint":
      return `exclude:${signExcludeBody(node)}`
  }
}

/**
 * Canonical signature for the body of an EXCLUDE constraint —
 * method + each element's expression node + operator + the optional
 * WHERE predicate. Captures everything the DDL printer would observe
 * so changes to any field surface as drop + add through the diff
 * engine.
 */
function signExcludeBody(node: ExcludeConstraintNode): string {
  const method = node.method ?? ""
  const elems = node.elements.map((e) => `${JSON.stringify(e.expr)}@${e.operator}`).join(";")
  const where = node.where === undefined ? "" : JSON.stringify(node.where)
  return `m:${method}|e:${elems}|w:${where}`
}

// ── Input normalization ────────────────────────────────────────────────

export function splitSchema(input: SchemaLike | SchemaSnapshot): {
  tables: SchemaDef
  schemas: readonly string[]
  sequences: SequencesMap
  roles: RolesMap
  grants: readonly GrantDef[]
  enums: Readonly<Record<string, readonly string[]>>
  views: Readonly<Record<string, CreateViewNode>>
  functions: readonly CreateFunctionNode[]
  triggers: readonly CreateTriggerNode[]
  rls: RlsMap
  policies: PoliciesList
} {
  if (isSchemaSnapshot(input)) return reviveSnapshot(input)
  if (isSchema(input)) {
    const lowered = lowerSchema(input)
    return {
      tables: withoutCatalogTables((lowered.normalized ?? input.tables) as SchemaDef),
      schemas: input.objects.schemas ?? [],
      sequences: lowered.sequences,
      roles: input.objects.roles ?? {},
      grants: input.objects.grants ?? [],
      enums: input.objects.enums,
      views: lowered.views,
      functions: input.objects.functions,
      triggers: lowered.triggers,
      rls: input.objects.rls,
      policies: lowered.policies,
    }
  }
  return {
    tables: withoutCatalogTables(input as SchemaDef),
    schemas: [],
    sequences: {},
    roles: {},
    grants: [],
    enums: {},
    views: {},
    functions: [],
    triggers: [],
    rls: {},
    policies: [],
  }
}

function assertNoDanglingCalls(
  before: ReturnType<typeof splitSchema>,
  after: ReturnType<typeof splitSchema>,
): void {
  const keptNames = new Set(after.functions.map((f) => f.name))
  const removed = new Set(before.functions.map((f) => f.name).filter((n) => !keptNames.has(n)))
  if (removed.size === 0) return
  const referrers: [string, unknown][] = [
    ...after.functions.map((f): [string, unknown] => [`function "${f.name}"`, f.body]),
    ...Object.entries(after.views).map(([n, v]): [string, unknown] => [`view "${n}"`, v.asSelect]),
    ...after.policies.map((p): [string, unknown] => [
      `policy "${p.name}" on "${p.table}"`,
      [p.using, p.withCheck],
    ]),
  ]
  for (const [label, node] of referrers) {
    for (const name of callNames(node)) {
      if (removed.has(name)) {
        throw new InvalidMigrationPlanError(
          `cannot remove function "${name}": ${label} in the target schema still calls it`,
        )
      }
    }
  }
}

/**
 * Lower a {@link SchemaDef} to the internal `{ [table]: NormalizedTable }`
 * shape. Accepts legacy column maps, `defineTable(...)` wrappers, and
 * pre-normalized entries interchangeably.
 */
export function normalizeSchema(schema: SchemaDef): Record<string, NormalizedTable> {
  if (isNormalizedRecord(schema)) return schema as Record<string, NormalizedTable>
  const out: Record<string, NormalizedTable> = {}
  for (const [name, entry] of Object.entries(schema)) {
    if (isTableDefinition(entry)) {
      out[name] = withSqliteOptions(
        buildNormalized(entry.columns, entry.constraints, entry.indexes, entry.comment),
        entry,
      )
      continue
    }
    if (isNormalizedTable(entry)) {
      out[name] = withSqliteOptions(
        buildNormalized(entry.columns, entry.constraints, entry.indexes, entry.comment),
        entry,
      )
      continue
    }
    out[name] = { columns: entry }
  }
  return out
}

function buildNormalized(
  columns: Record<string, ColumnBuilder<any, any, any>>,
  constraints: TableConstraints | undefined,
  indexes: readonly IndexDef[] | undefined,
  comment: string | undefined,
): NormalizedTable {
  const out: NormalizedTable = { columns }
  if (constraints) (out as { constraints?: TableConstraints }).constraints = constraints
  if (indexes) (out as { indexes?: readonly IndexDef[] }).indexes = indexes
  if (comment !== undefined) (out as { comment?: string }).comment = comment
  return out
}

function isNormalizedTable(entry: unknown): entry is NormalizedTable {
  if (entry === null || typeof entry !== "object") return false
  const obj = entry as Record<string, unknown>
  if (!("columns" in obj) || typeof obj["columns"] !== "object" || obj["columns"] === null) {
    return false
  }
  // A ColumnBuilder also has a "columns" key? No — a ColumnBuilder has
  // `_def`. The legacy shape is a Record<string, ColumnBuilder>; it
  // would not have a top-level `columns` field unless the user happened
  // to name a column "columns", which is a string → ColumnBuilder, not
  // an object-of-columns. The nested object here is always a columns
  // map.
  for (const v of Object.values(obj["columns"] as Record<string, unknown>)) {
    return v !== null && typeof v === "object" && "_def" in (v as object)
  }
  return true
}

// ── Topological sort ──

/**
 * Order new tables so a table that FK-references another new table
 * comes after it. Cycles are broken arbitrarily (and flagged in
 * practice via SQL errors on the driver side — FK cycles almost always
 * mean the schema is wrong).
 */
function topoSortForCreation(tables: string[], schema: Record<string, NormalizedTable>): string[] {
  const deps = new Map<string, Set<string>>()
  for (const t of tables) {
    const needs = new Set<string>()
    const entry = schema[t]!
    for (const col of Object.values(entry.columns)) {
      const ref = col._def.references?.table
      if (ref && tables.includes(ref) && ref !== t) needs.add(ref)
    }
    for (const fk of entry.constraints?.foreignKeys ?? []) {
      const ref = fk.references.table
      if (tables.includes(ref) && ref !== t) needs.add(ref)
    }
    deps.set(t, needs)
  }

  const ordered: string[] = []
  const visited = new Set<string>()
  const visiting = new Set<string>()

  function visit(t: string): void {
    if (visited.has(t)) return
    if (visiting.has(t)) {
      // Cycle — fall through; SQL engine will surface it.
      return
    }
    visiting.add(t)
    for (const dep of deps.get(t) ?? []) visit(dep)
    visiting.delete(t)
    visited.add(t)
    ordered.push(t)
  }

  for (const t of tables) visit(t)
  return ordered
}
