import type {
  AlterColumnSet,
  AlterTableNode,
  AlterTypeAddValueNode,
  AlterTypeRenameNode,
  AlterTypeRenameValueNode,
  ColumnCollation,
  ColumnDefinitionNode,
  CommentNode,
  CreateDomainNode,
  CreateExtensionNode,
  CreateFunctionNode,
  CreateIndexNode,
  CreateSchemaNode,
  CreateTableNode,
  CreateTypeEnumNode,
  CreateViewNode,
  DDLNode,
  Deferrable,
  DropDomainNode,
  DropExtensionNode,
  DropIndexNode,
  DropSchemaNode,
  DropTableNode,
  DropTypeNode,
  DropViewNode,
  ExcludeConstraintNode,
  ForeignKeyConstraintNode,
  IndexColumnNode,
  RefreshMaterializedViewNode,
  ResetIdentityNode,
  TableConstraintNode,
  RebuildCopyNode,
  RebuildObjectNode,
  RebuildSequenceNode,
  TruncateTableNode,
} from "../ast/ddl-nodes.ts"
import { createSelectNode } from "../ast/nodes.ts"
import type { ExpressionNode, SelectNode, TableRefNode } from "../ast/nodes.ts"
import { outputName } from "../ast/output-name.ts"
import {
  assertFeature,
  supportsFeature,
  unsupportedForm,
  unsupportedFeature,
} from "../dialect/features.ts"
import type { DialectLike } from "../dialect/types.ts"
import type { Engine } from "../dialect/version.ts"
import { InternalError, InvalidDdlError } from "../errors.ts"
import type { UnsupportedDialectFeatureError } from "../errors.ts"
import type { IdentityDef } from "../schema/column.ts"
import type { CompiledQuery, SQLDialect } from "../types.ts"
import { bindParam } from "../utils/bind.ts"
import { collationOn } from "../utils/collation.ts"
import { columnConstraintName } from "../utils/constraint-name.ts"
import { deferrableClause } from "../utils/deferrable.ts"
import { quoteIdentifier, quoteTableRef } from "../utils/identifier.ts"
import { formatParam } from "../utils/param.ts"
import { hasParamSentinel, resolveRawSentinels } from "../utils/raw-sentinel.ts"
import {
  collationName,
  quoteStringLiteral,
  validateDataType,
  validateExtensionName,
  validateExtensionVersion,
  validateFunctionName,
  validateOperator,
} from "../utils/security.ts"
import { printVirtualTable } from "./ddl-fts5.ts"
import {
  printCreateFunction,
  functionBody,
  printDropFunction,
  printCreateTrigger,
  printDropTrigger,
} from "./ddl-functions.ts"
import {
  printVacuum,
  printAnalyze,
  printReindex,
  printLockTable,
  printCopy,
  printListen,
  printUnlisten,
  printNotify,
} from "./ddl-maintenance.ts"
import { printPartitionAction, printPartitioning } from "./ddl-partitions.ts"
import { printCreatePolicy, printDropPolicy, printAlterPolicy } from "./ddl-policies.ts"
import { printRoleNode } from "./ddl-roles.ts"
import { printCreateSequence, printDropSequence, printAlterSequence } from "./ddl-sequences.ts"
import { mapColumnType, oneOfExpression } from "./ddl-types.ts"
import type { ColumnShape } from "./ddl-types.ts"
import { withTextCounts } from "./row-count.ts"
import { cutsRows, hasDistinctOn } from "./set-operation.ts"

/**
 * Optional callback used by CREATE TABLE ... AS SELECT and CREATE VIEW ... AS
 * to render the embedded SELECT using the dialect's BasePrinter. Without it
 * the SELECT body falls back to a placeholder; callers using DDLPrinter
 * through `generateDDL(db)` will always have it wired up.
 */
export type SelectPrinter = (node: SelectNode) => CompiledQuery

interface ColumnContext {
  table: string
  tableLevel: string[]
  constraints: readonly TableConstraintNode[]
  strict?: boolean
}

function shapeOf(col: ColumnDefinitionNode): ColumnShape {
  return {
    ...(col.oneOf === undefined ? {} : { oneOf: col.oneOf }),
    ...(col.enumName === undefined ? {} : { enumName: col.enumName }),
  }
}

const MYSQL_NOW = /^(?:CURRENT_TIMESTAMP|NOW|LOCALTIME|LOCALTIMESTAMP)(?:\(\))?$/i

const MYSQL_EXPRESSION_DEFAULT = /^(?:\w*text|\w*blob|json)$/i

/**
 * MySQL refuses `SET DEFAULT` with a TEXT or JSON column's `('x')` or `NULL`, and with
 * `CURRENT_TIMESTAMP`. MODIFY takes them all.
 */
function isMysqlModify(set: AlterColumnSet, definition: ColumnDefinitionNode | undefined): boolean {
  if (definition?.onUpdateNow) return true
  if (set.type === "set_default" || set.type === "drop_default") {
    if (definition === undefined) return false
    if (set.type === "set_default" && set.value.type !== "literal") return true
    const { dataType, dialectTypes, notNull } = definition
    return (
      (set.type === "set_default" || !notNull) &&
      MYSQL_EXPRESSION_DEFAULT.test(
        mapColumnType("mysql", dataType, dialectTypes, shapeOf(definition)).type,
      )
    )
  }
  return (
    set.type === "set_not_null" ||
    set.type === "drop_not_null" ||
    set.type === "set_data_type" ||
    set.type === "set_comment" ||
    set.type === "set_on_update_now"
  )
}

/**
 * DISTINCT ON needs an order, and SQL Server rejects ORDER BY in a view without TOP or OFFSET. As
 * a derived table the query prints without it.
 */
function withoutTopLevelOrder(node: SelectNode): SelectNode {
  if (!hasDistinctOn(node) || node.setOp || cutsRows(node)) return node
  const columns: ExpressionNode[] = []
  for (const item of node.columns) {
    const column = outputName(item)
    if (column === undefined) return node
    columns.push({ type: "column_ref", column })
  }
  if (columns.length === 0) return node
  return {
    ...createSelectNode(),
    ctes: node.ctes,
    columns,
    from: { type: "subquery", query: { ...node, ctes: [] }, alias: "sumak_v" },
  }
}

const FILTER_OPERATORS: ReadonlySet<string> = new Set(["=", "<>", "!=", "<", "<=", ">", ">="])

/** @internal */
export class DDLPrinter {
  readonly dialect: SQLDialect
  readonly info: DialectLike
  params: unknown[] = []
  readonly selectPrinter?: SelectPrinter

  constructor(dialect: SQLDialect, selectPrinter?: SelectPrinter, info?: DialectLike) {
    this.dialect = dialect
    this.info = info ?? dialect
    this.selectPrinter = selectPrinter
  }

  isMariadb(): boolean {
    return typeof this.info !== "string" && this.info.engine === "mariadb"
  }

  print(node: DDLNode): CompiledQuery {
    this.params = []
    const sql = this.printNode(node)
    return { sql, params: [...this.params] }
  }

  /**
   * The text of one part of a schema: an expression, the query of a view, or the body of a function
   * as it stands between the dollar quotes.
   *
   * @internal
   */
  fragment(part: ExpressionNode | CreateViewNode | CreateFunctionNode): CompiledQuery {
    this.params = []
    const sql =
      part.type === "create_view"
        ? this.viewQuery(part)
        : part.type === "create_function"
          ? functionBody(this, part)
          : this.printExpr(part)
    return { sql, params: [...this.params] }
  }

  private printNode(node: DDLNode): string {
    switch (node.type) {
      case "create_table":
        return this.printCreateTable(node)
      case "alter_table":
        return this.printAlterTable(node)
      case "drop_table":
        return this.printDropTable(node)
      case "create_index":
        return this.printCreateIndex(node)
      case "drop_index":
        return this.printDropIndex(node)
      case "create_view":
        return this.printCreateView(node)
      case "drop_view":
        return this.printDropView(node)
      case "refresh_materialized_view":
        return this.printRefreshMaterializedView(node)
      case "truncate_table":
        return this.printTruncateTable(node)
      case "create_schema":
        return this.printCreateSchema(node)
      case "drop_schema":
        return this.printDropSchema(node)
      case "comment_on":
        return this.printCommentOn(node)
      case "backfill_column":
        return `UPDATE ${quoteTableRef(node.table.name, this.dialect, node.table.schema)} SET ${quoteIdentifier(node.column, this.dialect)} = ${this.printExpr(node.value)}`
      case "rebuild_copy":
      case "rebuild_sequence":
      case "rebuild_object":
        return this.printRebuild(node)
      case "create_virtual_table":
      case "fill_virtual_table":
        return printVirtualTable(node, this.info)
      case "reset_identity":
        return this.printResetIdentity(node)
      case "create_sequence":
        return printCreateSequence(this, node)
      case "drop_sequence":
        return printDropSequence(this, node)
      case "alter_sequence":
        return printAlterSequence(this, node)
      case "vacuum":
        return printVacuum(this, node)
      case "analyze":
        return printAnalyze(this, node)
      case "reindex":
        return printReindex(this, node)
      case "create_policy":
        return printCreatePolicy(this, node)
      case "drop_policy":
        return printDropPolicy(this, node)
      case "alter_policy":
        return printAlterPolicy(this, node)
      case "create_extension":
        return this.printCreateExtension(node)
      case "drop_extension":
        return this.printDropExtension(node)
      case "create_type_enum":
        return this.printCreateTypeEnum(node)
      case "drop_type":
        return this.printDropType(node)
      case "create_domain":
        return this.printCreateDomain(node)
      case "drop_domain":
        return this.printDropDomain(node)
      case "alter_type_add_value":
        return this.printAlterTypeAddValue(node)
      case "alter_type_rename":
        return this.printAlterTypeRename(node)
      case "alter_type_rename_value":
        return this.printAlterTypeRenameValue(node)
      case "lock_table":
        return printLockTable(this, node)
      case "copy":
        return printCopy(this, node)
      case "listen":
        return printListen(this, node)
      case "unlisten":
        return printUnlisten(this, node)
      case "notify":
        return printNotify(this, node)
      case "create_function":
        return printCreateFunction(this, node)
      case "drop_function":
        return printDropFunction(this, node)
      case "create_trigger":
        return printCreateTrigger(this, node)
      case "drop_trigger":
        return printDropTrigger(this, node)
      case "create_role":
      case "alter_role":
      case "drop_role":
      case "grant":
      case "revoke":
        return printRoleNode(node, this.dialect)
    }
  }

  /**
   * SQL Server rejects `IF NOT EXISTS` on every CREATE flavor released
   * as of SQL Server 2022 (preview 2025 adds it for CREATE TABLE only).
   * Refuse at print time with a pointer at the `IF NOT EXISTS(SELECT …)`
   * wrapper pattern, rather than emitting unexecutable DDL.
   */
  private guardIfNotExistsOnMssql(
    kind: string,
    ifNotExists: boolean | undefined,
    runsOn: readonly Engine[],
  ): void {
    if (ifNotExists && this.dialect === "mssql") {
      throw unsupportedForm(
        this.info,
        `${kind} IF NOT EXISTS — wrap in IF NOT EXISTS(SELECT * FROM sys.<catalog> WHERE name = '…') BEGIN … END`,
        runsOn,
      )
    }
  }

  private printCreateSchema(node: CreateSchemaNode): string {
    this.guardIfNotExistsOnMssql("CREATE SCHEMA", node.ifNotExists, ["pg"])
    const parts = ["CREATE SCHEMA"]
    if (node.ifNotExists) parts.push("IF NOT EXISTS")
    parts.push(quoteIdentifier(node.name, this.dialect))
    if (node.authorization) {
      parts.push("AUTHORIZATION", quoteIdentifier(node.authorization, this.dialect))
    }
    return parts.join(" ")
  }

  private printDropSchema(node: DropSchemaNode): string {
    const parts = ["DROP SCHEMA"]
    if (node.ifExists) parts.push("IF EXISTS")
    parts.push(quoteIdentifier(node.name, this.dialect))
    if (node.cascade) parts.push("CASCADE")
    return parts.join(" ")
  }

  private printCreateExtension(node: CreateExtensionNode): string {
    // Only PG has CREATE EXTENSION. The other dialects either ship
    // extensions via different mechanisms (MySQL `INSTALL PLUGIN`,
    // MSSQL CLR / linked-server config — neither is DDL) or don't
    // surface anything comparable in SQL at all (SQLite loads
    // extensions through the C API, not a SQL statement). Refuse
    // up front rather than emit DDL the engine will reject.
    assertFeature(this.info, "EXTENSIONS")
    // Name lands unquoted (PG-style identifier) but we still gate it
    // through a stricter regex than `quoteIdentifier` would — the
    // unquoted-identifier slot can't safely hold attacker-controlled
    // input, so reject anything that isn't a plain identifier
    // (alphanumerics + underscore + hyphen, since `uuid-ossp` is real).
    validateExtensionName(node.name)
    const parts: string[] = ["CREATE EXTENSION"]
    if (node.ifNotExists) parts.push("IF NOT EXISTS")
    parts.push(quoteIdentifier(node.name, this.dialect))
    if (node.schema) {
      parts.push("SCHEMA", quoteIdentifier(node.schema, this.dialect))
    }
    if (node.version !== undefined) {
      validateExtensionVersion(node.version)
      parts.push("VERSION", quoteStringLiteral(node.version, this.dialect))
    }
    if (node.cascade) parts.push("CASCADE")
    return parts.join(" ")
  }

  private printDropExtension(node: DropExtensionNode): string {
    assertFeature(this.info, "EXTENSIONS")
    if (node.names.length === 0) {
      // The builder constructor always seeds at least one name, but a
      // hand-rolled AST could land here. PG would reject `DROP EXTENSION
      // ;` with a syntax error — surface that as a clearer message.
      throw new InvalidDdlError("DROP EXTENSION requires at least one extension name.")
    }
    if (node.cascade && node.restrict) {
      // The builder normalizes this to "last call wins" but a
      // hand-built node could still set both flags. PG would error
      // anyway; bail with a useful diagnostic before emitting.
      throw new InvalidDdlError("DROP EXTENSION: CASCADE and RESTRICT are mutually exclusive.")
    }
    for (const n of node.names) validateExtensionName(n)
    const parts: string[] = ["DROP EXTENSION"]
    if (node.ifExists) parts.push("IF EXISTS")
    parts.push(node.names.map((n) => quoteIdentifier(n, this.dialect)).join(", "))
    if (node.cascade) parts.push("CASCADE")
    if (node.restrict) parts.push("RESTRICT")
    return parts.join(" ")
  }

  private printCreateTypeEnum(node: CreateTypeEnumNode): string {
    // Only PG has `CREATE TYPE … AS ENUM`. MySQL only has the inline
    // column shape (no `CREATE TYPE` grammar); SQLite has no enum
    // type; MSSQL's `CREATE TYPE` is an entirely different shape
    // (`AS TABLE` or `FROM existing_type`). Refuse up front rather
    // than emit DDL the engine will reject.
    assertFeature(this.info, "CUSTOM_TYPES")
    // Names land in the identifier slot — quoted by `quoteIdentifier`,
    // but we still gate via the stricter `validateFunctionName` regex
    // (alphanumerics + underscore, no hyphens) since enum type names
    // don't have the legacy hyphen carve-out that `validateExtensionName`
    // does. Anything outside the regex is rejected as injection.
    const escaped = node.values.map((v) => quoteStringLiteral(v, this.dialect)).join(", ")
    return `CREATE TYPE ${this.quoteTypeName(node.name)} AS ENUM (${escaped})`
  }

  private quoteTypeName(name: string): string {
    const parts = name.split(".")
    if (parts.length > 2) validateFunctionName(name)
    for (const p of parts) validateFunctionName(p)
    return parts.map((p) => quoteIdentifier(p, this.dialect)).join(".")
  }

  private printDropType(node: DropTypeNode): string {
    assertFeature(this.info, "CUSTOM_TYPES")
    if (node.names.length === 0) {
      throw new InvalidDdlError("DROP TYPE requires at least one type name.")
    }
    if (node.cascade && node.restrict) {
      throw new InvalidDdlError("DROP TYPE: CASCADE and RESTRICT are mutually exclusive.")
    }
    const parts: string[] = ["DROP TYPE"]
    if (node.ifExists) parts.push("IF EXISTS")
    parts.push(node.names.map((n) => this.quoteTypeName(n)).join(", "))
    if (node.cascade) parts.push("CASCADE")
    if (node.restrict) parts.push("RESTRICT")
    return parts.join(" ")
  }

  private printCreateDomain(node: CreateDomainNode): string {
    assertFeature(this.info, "CUSTOM_TYPES")
    if (!node.dataType) {
      throw new InvalidDdlError(
        `CREATE DOMAIN "${node.name}" requires a base data type — call .dataType(...) before compiling.`,
      )
    }
    validateFunctionName(node.name)
    validateDataType(node.dataType)
    const parts: string[] = [
      "CREATE DOMAIN",
      quoteIdentifier(node.name, this.dialect),
      "AS",
      node.dataType,
    ]
    if (node.defaultExpression !== undefined) {
      parts.push("DEFAULT", this.printExpr(node.defaultExpression))
    }
    if (node.notNull) parts.push("NOT NULL")
    if (node.check !== undefined) {
      if (node.checkConstraintName !== undefined) {
        validateFunctionName(node.checkConstraintName)
        parts.push("CONSTRAINT", quoteIdentifier(node.checkConstraintName, this.dialect))
      }
      parts.push("CHECK", `(${this.printExpr(node.check)})`)
    }
    return parts.join(" ")
  }

  private printDropDomain(node: DropDomainNode): string {
    assertFeature(this.info, "CUSTOM_TYPES")
    if (node.names.length === 0) {
      throw new InvalidDdlError("DROP DOMAIN requires at least one domain name.")
    }
    if (node.cascade && node.restrict) {
      throw new InvalidDdlError("DROP DOMAIN: CASCADE and RESTRICT are mutually exclusive.")
    }
    for (const n of node.names) validateFunctionName(n)
    const parts: string[] = ["DROP DOMAIN"]
    if (node.ifExists) parts.push("IF EXISTS")
    parts.push(node.names.map((n) => quoteIdentifier(n, this.dialect)).join(", "))
    if (node.cascade) parts.push("CASCADE")
    if (node.restrict) parts.push("RESTRICT")
    return parts.join(" ")
  }

  private printAlterTypeAddValue(node: AlterTypeAddValueNode): string {
    // Shares the `CUSTOM_TYPES` feature gate with `CREATE TYPE AS ENUM`
    // — the statement only exists on PG and only makes sense on a type
    // created via that shape.
    assertFeature(this.info, "CUSTOM_TYPES")
    if (node.value === "") {
      // Builders seed `value: ""` and require `.value(...)`; refuse with a
      // pointer at the missing call rather than emit `ADD VALUE ''` (which
      // PG would accept as a literal empty-string label — almost
      // certainly not what the caller meant).
      throw new InvalidDdlError(
        `ALTER TYPE "${node.name}" ADD VALUE requires a non-empty value — call .value(...) before compiling.`,
      )
    }
    const parts: string[] = ["ALTER TYPE", this.quoteTypeName(node.name), "ADD VALUE"]
    if (node.ifNotExists) parts.push("IF NOT EXISTS")
    parts.push(quoteStringLiteral(node.value, this.dialect))
    if (node.position) {
      parts.push(node.position.kind, quoteStringLiteral(node.position.existing, this.dialect))
    }
    return parts.join(" ")
  }

  private printAlterTypeRename(node: AlterTypeRenameNode): string {
    // Same feature gate as the other ALTER TYPE forms: PG only.
    assertFeature(this.info, "CUSTOM_TYPES")
    if (node.newName === "") {
      // Mirrors the `AlterTypeAddValueNode` empty-value diagnostic —
      // builders seed `newName: ""` and require `.to(...)`. Refuse here
      // rather than emit `RENAME TO ""` (which PG would reject as a
      // bad identifier anyway, with a less helpful message).
      throw new InvalidDdlError(
        `ALTER TYPE "${node.name}" RENAME TO requires a non-empty target name — pass it to alterTypeRename(name, newName) or call .to(...) before compiling.`,
      )
    }
    validateFunctionName(node.newName)
    return [
      "ALTER TYPE",
      this.quoteTypeName(node.name),
      "RENAME TO",
      quoteIdentifier(node.newName, this.dialect),
    ].join(" ")
  }

  private printAlterTypeRenameValue(node: AlterTypeRenameValueNode): string {
    // Same feature gate — PG only. RENAME VALUE is PG 10+ specifically,
    // but the dialect-level `CUSTOM_TYPES` flag is granular enough for
    // the cross-dialect refusal; older PG versions raise their own
    // syntax error if the server doesn't recognize the form.
    assertFeature(this.info, "CUSTOM_TYPES")
    if (node.oldValue === "") {
      // Refuse with a pointer at `.from(...)` rather than emit a
      // literal empty-string label (which PG would treat as a real
      // search target — almost certainly not what the caller meant).
      throw new InvalidDdlError(
        `ALTER TYPE "${node.name}" RENAME VALUE requires a non-empty old value — call .from(...) before compiling.`,
      )
    }
    if (node.newValue === "") {
      throw new InvalidDdlError(
        `ALTER TYPE "${node.name}" RENAME VALUE requires a non-empty new value — call .to(...) before compiling.`,
      )
    }
    validateFunctionName(node.name)
    return [
      "ALTER TYPE",
      quoteIdentifier(node.name, this.dialect),
      "RENAME VALUE",
      quoteStringLiteral(node.oldValue, this.dialect),
      "TO",
      quoteStringLiteral(node.newValue, this.dialect),
    ].join(" ")
  }

  private printCreateTable(node: CreateTableNode): string {
    if (node.ifNotExists) assertFeature(this.info, "IF_NOT_EXISTS_TABLE")
    const parts: string[] = ["CREATE"]
    if (node.temporary) parts.push("TEMPORARY")
    parts.push("TABLE")
    if (node.ifNotExists) parts.push("IF NOT EXISTS")
    parts.push(quoteTableRef(node.table.name, this.dialect, node.table.schema))

    if (node.asSelect) {
      parts.push("AS")
      parts.push(`(${this.renderSelect(node.asSelect)})`)
      return parts.join(" ")
    }

    if (node.partitionOf !== undefined) {
      parts.push(printPartitioning(node, this.info))
      return parts.join(" ")
    }

    const defs: string[] = []
    const sqliteOptions = this.dialect === "sqlite"
    const ctx: ColumnContext = {
      table: node.rebuildOf ?? node.table.name,
      tableLevel: [],
      constraints: node.constraints,
      ...(sqliteOptions && node.strict ? { strict: true } : {}),
    }
    for (const col of node.columns) {
      defs.push(this.printColumnDef(col, ctx))
    }
    defs.push(...ctx.tableLevel)
    this.assertKeyColumns(node)
    for (const constraint of node.constraints) {
      defs.push(this.printConstraint(constraint))
    }
    parts.push(`(${defs.join(", ")})`)
    if (node.partitionBy !== undefined) parts.push(printPartitioning(node, this.info))
    if (sqliteOptions) {
      const options = [
        ...(node.strict ? ["STRICT"] : []),
        ...(node.withoutRowid ? ["WITHOUT ROWID"] : []),
      ]
      if (options.length > 0) parts[parts.length - 1] += ` ${options.join(", ")}`
    }
    return parts.join(" ")
  }

  private printRebuild(node: RebuildCopyNode | RebuildSequenceNode | RebuildObjectNode): string {
    if (this.dialect !== "sqlite") {
      throw unsupportedForm(this.info, "a table rebuild (only SQLite needs one; use ALTER TABLE)", [
        "sqlite",
      ])
    }
    if (node.type === "rebuild_object") return node.sql
    if (node.type === "rebuild_sequence") {
      const to = quoteStringLiteral(node.to.name, "sqlite")
      if (node.phase === "clear") return `DELETE FROM sqlite_sequence WHERE name = ${to}`
      return `INSERT INTO sqlite_sequence (name, seq) SELECT ${to}, seq FROM sqlite_sequence WHERE name = ${quoteStringLiteral(node.from.name, "sqlite")}`
    }
    const names = node.columns.map((c) => quoteIdentifier(c.name, "sqlite"))
    const values = node.columns.map((c, i) =>
      c.value === undefined ? names[i]! : this.printExpr(c.value),
    )
    const rowid = node.rowid ? ["rowid"] : []
    return `INSERT INTO ${quoteTableRef(node.to.name, "sqlite")} (${[...rowid, ...names].join(", ")}) SELECT ${[...rowid, ...values].join(", ")} FROM ${quoteTableRef(node.from.name, "sqlite")}`
  }

  private printResetIdentity(node: ResetIdentityNode): string {
    if (this.dialect !== "pg") {
      throw unsupportedForm(this.info, "resetting an identity sequence", ["pg"])
    }
    const table = quoteTableRef(node.table.name, "pg", node.table.schema)
    const column = quoteIdentifier(node.column, "pg")
    const { startWith, incrementBy = 1, minValue, maxValue } = node.options ?? {}
    const next =
      BigInt(incrementBy) < 0n
        ? `least(coalesce((SELECT min(${column}) FROM ${table}), 0) - 1, ${startWith ?? maxValue ?? -1})`
        : `greatest(coalesce((SELECT max(${column}) FROM ${table}), 0) + 1, ${startWith ?? minValue ?? 1})`
    return `SELECT setval(pg_get_serial_sequence(${quoteStringLiteral(table, "pg")}, ${quoteStringLiteral(node.column, "pg")}), ${next}, false)`
  }

  private identityOptions(identity: IdentityDef): string {
    const o = identity.options
    const parts: string[] = []
    if (o.startWith !== undefined) parts.push(`START WITH ${o.startWith}`)
    if (o.incrementBy !== undefined) parts.push(`INCREMENT BY ${o.incrementBy}`)
    if (o.minValue !== undefined) parts.push(`MINVALUE ${o.minValue}`)
    if (o.maxValue !== undefined) parts.push(`MAXVALUE ${o.maxValue}`)
    if (o.cache !== undefined) parts.push(`CACHE ${o.cache}`)
    if (o.cycle === true) parts.push("CYCLE")
    return parts.length === 0 ? "" : ` (${parts.join(" ")})`
  }

  private printIdentity(identity: IdentityDef, column: string): string {
    const kind = identity.kind === "always" ? "ALWAYS" : "BY DEFAULT"
    switch (this.dialect) {
      case "pg":
        return `GENERATED ${kind} AS IDENTITY${this.identityOptions(identity)}`
      case "mssql": {
        if (identity.kind === "byDefault") {
          throw unsupportedForm(
            this.info,
            `GENERATED BY DEFAULT AS IDENTITY on "${column}" (an IDENTITY column refuses an explicit value; use generatedAlwaysAsIdentity())`,
            ["pg"],
          )
        }
        const { minValue, maxValue, cache, cycle } = identity.options
        const unsupported = [
          ["minValue", minValue],
          ["maxValue", maxValue],
          ["cache", cache],
          ["cycle", cycle],
        ].find(([, value]) => value !== undefined)
        if (unsupported !== undefined) {
          throw unsupportedForm(
            this.info,
            `identity option ${unsupported[0] as string} on "${column}" (SQL Server takes startWith and incrementBy)`,
            ["pg"],
          )
        }
        return `IDENTITY(${identity.options.startWith ?? 1},${identity.options.incrementBy ?? 1})`
      }
      default:
        throw unsupportedForm(
          this.info,
          `identity column "${column}" (use serial() for an auto-increment column)`,
          ["pg", "mssql"],
        )
    }
  }

  private printColumnDef(col: ColumnDefinitionNode, ctx?: ColumnContext): string {
    const mapped = mapColumnType(this.dialect, col.dataType, col.dialectTypes, {
      ...shapeOf(col),
      ...(ctx?.strict ? { strict: true } : {}),
    })
    let dataType = mapped.type
    const trailingTokens: string[] = [...mapped.trailing]
    if (mapped.unkeyable && (col.primaryKey || col.unique)) {
      throw this.unkeyable(col.name, mapped.type)
    }
    if (col.autoIncrement) {
      switch (this.dialect) {
        case "mysql":
          if (!trailingTokens.includes("AUTO_INCREMENT")) trailingTokens.push("AUTO_INCREMENT")
          break
        case "mssql":
          if (!trailingTokens.includes("IDENTITY(1,1)")) trailingTokens.push("IDENTITY(1,1)")
          break
        case "pg": {
          // Rewrite bare integer types to their SERIAL variants —
          // matches how `serial()/bigserial()` on the schema layer
          // already works. `GENERATED BY DEFAULT AS IDENTITY` is an
          // alternative but SERIAL is still the widely-deployed form.
          const upper = dataType.trim().toUpperCase()
          if (upper === "INTEGER" || upper === "INT") dataType = "SERIAL"
          else if (upper === "BIGINT") dataType = "BIGSERIAL"
          else if (upper === "SMALLINT") dataType = "SMALLSERIAL"
          // Any other type (text/bool/etc.) + autoIncrement is user
          // error; leave as-is and let the DB reject it.
          break
        }
        case "sqlite":
          // SQLite's `AUTOINCREMENT` requires `INTEGER PRIMARY KEY`.
          // We can't know here whether the column is the PK (that flag
          // is on `col.primaryKey` above) but the common case is to
          // combine them. Emit only when PK is set.
          if (col.primaryKey) trailingTokens.push("AUTOINCREMENT")
          break
      }
    }
    let identity: string | undefined
    if (col.identity) {
      if (this.dialect === "mssql" && dataType.trim().toLowerCase() === "integer") dataType = "int"
      identity = this.printIdentity(col.identity, col.name)
    }
    this.assertAutoIncrementKeyed(col, ctx)
    // Validate the final (post-autoIncrement-rewrite) data type before
    // splicing into DDL. Without this, `addColumn("x", "INT; DROP
    // TABLE …")` would land verbatim in CREATE TABLE. CAST paths
    // already validate; the DDL path was missed.
    validateDataType(dataType)
    if (this.dialect === "mssql" && col.generatedAs && col.collation !== undefined) {
      throw unsupportedForm(
        this.info,
        `collate() on the computed column "${col.name}" (write COLLATE in its expression)`,
        ["pg", "mysql", "mariadb", "sqlite"],
      )
    }
    const parts: string[] = [
      quoteIdentifier(col.name, this.dialect),
      dataType,
      ...this.collate(col.name, col.collation),
    ]
    if (identity !== undefined) parts.push(identity)
    if (col.primaryKey) parts.push("PRIMARY KEY")
    if (trailingTokens.length > 0) parts.push(...trailingTokens)
    if (this.dialect === "mssql" && col.generatedAs) {
      const { expression, stored } = col.generatedAs
      parts.splice(1, parts.length - 1, `AS (${this.printExpr(expression)})`)
      if (stored) parts.push("PERSISTED")
    }
    // MySQL takes NOT NULL only after the generation clause.
    if (this.dialect === "mysql" && col.generatedAs)
      parts.push(this.printGenerated(col.generatedAs))
    if (col.notNull) parts.push("NOT NULL")
    const named = ctx !== undefined && (this.dialect === "mssql" || this.dialect === "mysql")
    if (col.unique) {
      if (col.uniqueNullsNotDistinct) {
        // PG 15+ — at most one NULL per unique column. Other dialects
        // either treat NULLs as not-equal (PG default, MySQL, SQLite) or
        // not-equal-and-rejected-as-duplicate (MSSQL allows at most one
        // NULL, but the syntax doesn't exist). Refuse rather than emit
        // a clause the engine will reject.
        if (this.dialect !== "pg") {
          throw unsupportedForm(this.info, "UNIQUE NULLS NOT DISTINCT", ["pg"])
        }
        parts.push("UNIQUE NULLS NOT DISTINCT")
      } else if (named && this.dialect === "mysql") {
        ctx.tableLevel.push(
          this.printConstraint({
            type: "unique_constraint",
            name: columnConstraintName(ctx.table, col.name, "unique"),
            columns: [col.name],
            ...(col.uniqueDeferrable === undefined ? {} : { deferrable: col.uniqueDeferrable }),
          }),
        )
      } else if (named) {
        parts.push("CONSTRAINT", this.constraintName(ctx.table, col.name, "unique"), "UNIQUE")
      } else {
        parts.push("UNIQUE")
      }
      if (!named || this.dialect !== "mysql") {
        parts.push(...this.deferral("DEFERRABLE_UNIQUE", col.uniqueDeferrable))
      }
    }
    if (col.defaultTo) parts.push("DEFAULT", this.printDefault(col.defaultTo, dataType))
    if (col.onUpdateNow) parts.push(this.onUpdateNow(col.name, dataType))
    const checkName =
      col.checkName ?? (named ? columnConstraintName(ctx.table, col.name, "check") : undefined)
    if (col.check && named && this.isMariadb()) {
      ctx.tableLevel.push(
        this.printConstraint({
          type: "check_constraint",
          name: checkName!,
          expression: col.check,
        }),
      )
    } else if (col.check) {
      if (checkName !== undefined) {
        parts.push("CONSTRAINT", quoteIdentifier(checkName, this.dialect))
      }
      parts.push("CHECK", `(${this.printExpr(col.check)})`)
    }
    if (
      col.oneOf !== undefined &&
      this.dialect !== "mysql" &&
      (this.dialect !== "pg" || col.enumName === undefined)
    ) {
      if (ctx !== undefined)
        parts.push("CONSTRAINT", this.constraintName(ctx.table, col.name, "check"))
      parts.push("CHECK", `(${this.printExpr(oneOfExpression(col.name, col.oneOf))})`)
    }
    if (col.references && named && this.dialect === "mysql") {
      ctx.tableLevel.push(
        this.printConstraint({
          type: "fk_constraint",
          name: columnConstraintName(ctx.table, col.name, "foreign_key"),
          columns: [col.name],
          references: {
            table: col.references.table,
            ...(col.references.schema === undefined ? {} : { schema: col.references.schema }),
            columns: [col.references.column],
            ...(col.references.onDelete ? { onDelete: col.references.onDelete } : {}),
            ...(col.references.onUpdate ? { onUpdate: col.references.onUpdate } : {}),
          },
          ...(col.references.deferrable === undefined
            ? {}
            : { deferrable: col.references.deferrable }),
        }),
      )
    } else if (col.references) {
      if (named) parts.push("CONSTRAINT", this.constraintName(ctx.table, col.name, "foreign_key"))
      parts.push(
        "REFERENCES",
        `${quoteTableRef(col.references.table, this.dialect, col.references.schema)}(${quoteIdentifier(col.references.column, this.dialect)})`,
      )
      if (col.references.onDelete) parts.push("ON DELETE", col.references.onDelete)
      if (col.references.onUpdate) parts.push("ON UPDATE", col.references.onUpdate)
      parts.push(...this.deferral("DEFERRABLE_FOREIGN_KEYS", col.references.deferrable))
    }
    if (col.generatedAs && this.dialect !== "mysql" && this.dialect !== "mssql") {
      parts.push(this.printGenerated(col.generatedAs))
    }
    // Inline column comment — MySQL only. PG has no inline form in
    // `CREATE TABLE`; the diff engine emits a follow-up `COMMENT ON
    // COLUMN` statement instead, so we leave the field alone on PG.
    // SQLite / MSSQL silently drop the inline comment (they're refused
    // at the standalone-CommentNode path; including the inline form in
    // CREATE TABLE would be a parse error or a no-op depending on the
    // engine, so we omit on those dialects too).
    if (col.comment !== undefined && this.dialect === "mysql") {
      parts.push("COMMENT", quoteStringLiteral(col.comment, this.dialect))
    }
    return parts.join(" ")
  }

  private onUpdateNow(column: string, dataType: string): string {
    const form = `onUpdateNow() on "${column}"`
    if (this.dialect !== "mysql") throw unsupportedFeature(this.info, "ON_UPDATE_NOW", form)
    const type = /^(?:timestamp|datetime)(\(\d\))?$/i.exec(dataType)
    if (type === null) {
      throw unsupportedForm(
        this.info,
        `${form} (its type is ${dataType}, not timestamp or datetime)`,
      )
    }
    return `ON UPDATE CURRENT_TIMESTAMP${type[1] ?? ""}`
  }

  private collate(column: string, collation: ColumnCollation | undefined): string[] {
    if (collation === undefined) return []
    const name = collationOn(collation, this.dialect)
    if (name === undefined) {
      throw unsupportedForm(
        this.info,
        `collate() on "${column}" (it names no collation for ${this.dialect})`,
      )
    }
    return ["COLLATE", collationName(name, this.dialect)]
  }

  private printGenerated(def: NonNullable<ColumnDefinitionNode["generatedAs"]>): string {
    const as = `GENERATED ALWAYS AS (${this.printExpr(def.expression)})`
    return def.stored ? `${as} STORED` : as
  }

  private constraintName(
    table: string,
    column: string,
    kind: "unique" | "check" | "foreign_key",
  ): string {
    return quoteIdentifier(columnConstraintName(table, column, kind), this.dialect)
  }

  private assertAutoIncrementKeyed(
    col: ColumnDefinitionNode,
    ctx: ColumnContext | undefined,
  ): void {
    if (!ctx || (this.dialect !== "mysql" && this.dialect !== "sqlite")) return
    const type = col.dataType.trim().toLowerCase()
    if (!col.autoIncrement && type !== "serial" && type !== "bigserial") return
    const keys = ctx.constraints.filter(
      (c) => c.type === "pk_constraint" || c.type === "unique_constraint",
    )
    const keyed =
      this.dialect === "sqlite"
        ? col.primaryKey === true ||
          keys.some(
            (c) =>
              c.type === "pk_constraint" && c.columns.length === 1 && c.columns[0] === col.name,
          )
        : col.primaryKey === true ||
          col.unique === true ||
          keys.some((c) => c.columns[0] === col.name)
    if (keyed) return
    throw unsupportedForm(
      this.info,
      this.dialect === "sqlite"
        ? `auto-increment column "${col.name}" that is not the primary key (SQLite only auto-increments an INTEGER PRIMARY KEY; add .primaryKey())`
        : `auto-increment column "${col.name}" that is not a key (MySQL needs it in an index; add .primaryKey() or .unique())`,
      ["pg", "mssql"],
    )
  }

  private unkeyable(column: string, type: string): UnsupportedDialectFeatureError {
    return unsupportedForm(
      this.info,
      `column "${column}" of type ${type} in a primary key or unique constraint (use varchar(n) for a column that is keyed)`,
      ["pg", "sqlite"],
    )
  }

  private assertKeyColumns(node: CreateTableNode): void {
    if (this.dialect !== "mysql" && this.dialect !== "mssql") return
    const types = new Map(
      node.columns.map((c) => [
        c.name,
        mapColumnType(this.dialect, c.dataType, c.dialectTypes, shapeOf(c)),
      ]),
    )
    for (const c of node.constraints) {
      if (c.type !== "pk_constraint" && c.type !== "unique_constraint") continue
      for (const name of c.columns) {
        const mapped = types.get(name)
        if (mapped?.unkeyable) throw this.unkeyable(name, mapped.type)
      }
    }
  }

  private printConstraint(c: TableConstraintNode): string {
    const namePrefix = c.name ? `CONSTRAINT ${quoteIdentifier(c.name, this.dialect)} ` : ""
    switch (c.type) {
      case "pk_constraint":
        return `${namePrefix}PRIMARY KEY (${c.columns.map((col) => quoteIdentifier(col, this.dialect)).join(", ")})`
      case "unique_constraint": {
        const list = c.columns.map((col) => quoteIdentifier(col, this.dialect)).join(", ")
        const cols = [`(${list})`, ...this.deferral("DEFERRABLE_UNIQUE", c.deferrable)].join(" ")
        if (c.nullsNotDistinct) {
          // PG 15+ `UNIQUE NULLS NOT DISTINCT` — treat NULLs as equal so
          // at most one row may have NULL in any of the columns. The
          // keyword goes BEFORE the column list per PG grammar.
          if (this.dialect !== "pg") {
            throw unsupportedForm(this.info, "UNIQUE NULLS NOT DISTINCT", ["pg"])
          }
          return `${namePrefix}UNIQUE NULLS NOT DISTINCT ${cols}`
        }
        return `${namePrefix}UNIQUE ${cols}`
      }
      case "check_constraint":
        return `${namePrefix}CHECK (${this.printExpr(c.expression)})${this.notValid(c)}`
      case "fk_constraint":
        return this.printForeignKeyConstraint(c, namePrefix) + this.notValid(c)
      case "exclude_constraint":
        return this.printExcludeConstraint(c, namePrefix)
    }
  }

  private deferral(
    feature: "DEFERRABLE_FOREIGN_KEYS" | "DEFERRABLE_UNIQUE",
    value: Deferrable | undefined,
  ): string[] {
    if (value === undefined) return []
    const clause = deferrableClause(value)
    if (supportsFeature(this.info, feature)) return [clause === "" ? "NOT DEFERRABLE" : clause]
    if (clause === "") return []
    throw unsupportedFeature(this.info, feature)
  }

  private notValid(c: { notValid?: boolean }): string {
    return c.notValid && this.dialect === "pg" ? " NOT VALID" : ""
  }

  /**
   * Emit a PG `EXCLUDE` constraint:
   *
   *     EXCLUDE [USING <method>] (<expr> WITH <op>, <expr> WITH <op>, …)
   *     [WHERE (<predicate>)]
   *
   * Method defaults to `gist` when unset (the only access method that
   * supports the range-overlap operator `&&`). Operator tokens are
   * passed through `validateOperator` so an attacker-controlled AST
   * built via `{ type: "exclude_constraint", elements: [...] }` cannot
   * smuggle in extra DDL through the per-element `WITH <op>` slot.
   *
   * Refused on every non-PG dialect — none of MySQL / SQLite / MSSQL
   * have an equivalent constraint grammar; the closest match is a
   * unique partial index, which is a different shape and best
   * expressed via the partial-index API.
   */
  private printExcludeConstraint(c: ExcludeConstraintNode, namePrefix: string): string {
    assertFeature(this.info, "EXCLUDE_CONSTRAINTS")
    const method = c.method ?? "gist"
    // Method is an identifier — same shape as `CREATE INDEX … USING <method>`.
    validateFunctionName(method)
    const elements = c.elements.map((e) => {
      validateOperator(e.operator)
      return `${this.printExpr(e.expr)} WITH ${e.operator}`
    })
    let out = `${namePrefix}EXCLUDE USING ${method} (${elements.join(", ")})`
    if (c.where) {
      out += ` WHERE (${this.printExpr(c.where)})`
    }
    return out
  }

  private printForeignKeyConstraint(c: ForeignKeyConstraintNode, namePrefix: string): string {
    const cols = c.columns.map((col) => quoteIdentifier(col, this.dialect)).join(", ")
    const refCols = c.references.columns.map((col) => quoteIdentifier(col, this.dialect)).join(", ")
    let result = `${namePrefix}FOREIGN KEY (${cols}) REFERENCES ${quoteTableRef(c.references.table, this.dialect, c.references.schema)} (${refCols})`
    if (c.references.onDelete) result += ` ON DELETE ${c.references.onDelete}`
    if (c.references.onUpdate) result += ` ON UPDATE ${c.references.onUpdate}`
    return [result, ...this.deferral("DEFERRABLE_FOREIGN_KEYS", c.deferrable)].join(" ")
  }

  private printAlterTable(node: AlterTableNode): string {
    const tableName = quoteTableRef(node.table.name, this.dialect, node.table.schema)

    // Some actions need a complete standalone statement on certain
    // dialects (MSSQL rename → `EXEC sp_rename …`; PG rename lives
    // under `ALTER TABLE` but has restrictions). Split the action list
    // into "ALTER TABLE … <clause>" chunks and "bare statement" chunks.
    // Clauses for the same ALTER TABLE target get comma-joined on the
    // dialects that support it (PG/MySQL); MSSQL and SQLite still
    // require separate statements.
    const clauses: string[] = []
    const standalone: string[] = []
    const verbatim = new Set<number>()
    // MySQL refuses MODIFY and ALTER COLUMN on one column in the same statement.
    const modified = new Set<string>()
    if (this.dialect === "mysql") {
      for (const a of node.actions) {
        if (a.kind === "alter_column" && isMysqlModify(a.set, a.definition)) modified.add(a.column)
      }
    }
    const modifies = new Map<
      string,
      { index: number; sets: AlterColumnSet[]; definition?: ColumnDefinitionNode }
    >()
    let dropDefaults = 0
    const columnCtx: ColumnContext = {
      table: node.table.name,
      tableLevel: [],
      constraints: [],
    }

    for (const action of node.actions) {
      switch (action.kind) {
        case "add_column":
          clauses.push(
            `${this.dialect === "mssql" ? "ADD" : "ADD COLUMN"} ${this.printColumnDef(action.column, columnCtx)}`,
          )
          clauses.push(...columnCtx.tableLevel.splice(0).map((c) => `ADD ${c}`))
          break
        case "drop_column":
          clauses.push(`DROP COLUMN ${quoteIdentifier(action.column, this.dialect)}`)
          break
        case "rename_column": {
          // SQL Server has no `ALTER TABLE … RENAME COLUMN` at all;
          // the idiomatic form is `EXEC sp_rename '<t>.<from>',
          // '<to>', 'COLUMN'`. All three args are SQL string literals;
          // escape via the same routine every other literal goes
          // through.
          //
          // INVARIANT: `node.table.schema` / `node.table.name` are
          // the RAW (unquoted) identifiers as they exist in the
          // database catalog. Do not pass bracket-quoted forms — the
          // surrounding `N'…'` literal would contain the brackets
          // verbatim and sp_rename would reject the nonexistent
          // `[dbo].[users]` object.
          if (this.dialect === "mssql") {
            const target = node.table.schema
              ? `${node.table.schema}.${node.table.name}.${action.from}`
              : `${node.table.name}.${action.from}`
            standalone.push(
              `EXEC sp_rename ${quoteStringLiteral(target, "mssql")}, ${quoteStringLiteral(action.to, "mssql")}, N'COLUMN'`,
            )
          } else {
            clauses.push(
              `RENAME COLUMN ${quoteIdentifier(action.from, this.dialect)} TO ${quoteIdentifier(action.to, this.dialect)}`,
            )
          }
          break
        }
        case "rename_table": {
          if (this.dialect === "mssql") {
            const target = node.table.schema
              ? `${node.table.schema}.${node.table.name}`
              : node.table.name
            standalone.push(
              `EXEC sp_rename ${quoteStringLiteral(target, "mssql")}, ${quoteStringLiteral(action.to, "mssql")}`,
            )
          } else {
            clauses.push(`RENAME TO ${quoteIdentifier(action.to, this.dialect)}`)
          }
          break
        }
        case "alter_column": {
          if (modified.has(action.column)) {
            const pending = modifies.get(action.column)
            if (pending) {
              pending.sets.push(action.set)
              pending.definition ??= action.definition
            } else {
              modifies.set(action.column, {
                index: clauses.length,
                sets: [action.set],
                definition: action.definition,
              })
              clauses.push("")
            }
            break
          }
          if (
            this.dialect === "mssql" &&
            (action.set.type === "drop_default" || action.set.type === "set_default")
          ) {
            assertFeature(this.info, "ALTER_COLUMN")
            verbatim.add(clauses.length)
            clauses.push(this.printMssqlDropDefault(node.table, action.column, dropDefaults++))
            if (action.set.type === "drop_default") break
          }
          clauses.push(this.printAlterColumn(action.column, action.set, action.definition))
          break
        }
        case "add_constraint":
          clauses.push(`ADD ${this.printConstraint(action.constraint)}`)
          break
        case "drop_constraint":
          clauses.push(
            `DROP ${action.foreignKey && this.dialect === "mysql" ? "FOREIGN KEY" : "CONSTRAINT"} ${quoteIdentifier(action.name, this.dialect)}`,
          )
          break
        case "validate_constraint":
          if (this.dialect !== "pg") {
            throw unsupportedForm(this.info, "VALIDATE CONSTRAINT", ["pg"])
          }
          clauses.push(`VALIDATE CONSTRAINT ${quoteIdentifier(action.name, "pg")}`)
          break
        case "alter_constraint":
          if (this.dialect !== "pg") {
            throw unsupportedForm(this.info, "ALTER CONSTRAINT", ["pg"])
          }
          clauses.push(
            `ALTER CONSTRAINT ${quoteIdentifier(action.name, "pg")} ${deferrableClause(action.deferrable) || "NOT DEFERRABLE"}`,
          )
          break
        case "drop_primary_key":
          if (this.dialect !== "mssql") {
            throw unsupportedForm(
              this.info,
              "ALTER TABLE drop_primary_key without a name (drop the constraint by its name)",
              ["mssql"],
            )
          }
          verbatim.add(clauses.length)
          clauses.push(this.printMssqlDropPrimaryKey(node.table))
          break
        case "attach_partition":
        case "detach_partition":
          clauses.push(printPartitionAction(action, this.info))
          break
        case "set_rls": {
          // PG only — no other dialect has equivalent grammar for
          // toggling per-row access control on a table. Refuse early
          // so the error points at the builder call rather than
          // surfacing as a parse failure at the engine.
          assertFeature(this.info, "ROW_LEVEL_SECURITY")
          switch (action.mode) {
            case "enable":
              clauses.push("ENABLE ROW LEVEL SECURITY")
              break
            case "disable":
              clauses.push("DISABLE ROW LEVEL SECURITY")
              break
            case "force":
              clauses.push("FORCE ROW LEVEL SECURITY")
              break
            case "no_force":
              clauses.push("NO FORCE ROW LEVEL SECURITY")
              break
          }
          break
        }
      }
    }

    for (const [column, pending] of modifies) {
      clauses[pending.index] = this.printMysqlModify(column, pending.sets, pending.definition)
    }

    const statements: string[] = []
    if (clauses.length > 0) {
      // pg and MySQL both accept comma-separated multi-action ALTER TABLE
      // (atomic; the ANSI form), except that pg takes a rename only on its own
      // and MySQL none next to a change that uses the new name.
      // SQLite permits only one action per
      // ALTER TABLE; MSSQL permits multiples only within a subset
      // (ADD COLUMN, DROP COLUMN) — safer to emit one-per-statement.
      const renames = node.actions.some(
        (a) => a.kind === "rename_column" || a.kind === "rename_table",
      )
      const canBatch = (this.dialect === "mysql" || this.dialect === "pg") && !renames
      if (canBatch) {
        statements.push(`ALTER TABLE ${tableName} ${clauses.join(", ")}`)
      } else {
        clauses.forEach((c, i) => {
          statements.push(verbatim.has(i) ? c : `ALTER TABLE ${tableName} ${c}`)
        })
      }
    }
    for (const s of standalone) statements.push(s)
    return statements.join("; ")
  }

  private printMysqlModify(
    column: string,
    sets: AlterColumnSet[],
    definition: ColumnDefinitionNode | undefined,
  ): string {
    if (!definition) {
      throw unsupportedForm(
        this.info,
        `ALTER COLUMN ${sets[0]!.type} (MySQL needs MODIFY COLUMN with the full column definition; set \`definition\` on the alter_column action)`,
        sets[0]!.type === "set_comment" || sets[0]!.type === "set_on_update_now" ? [] : ["pg"],
      )
    }
    const {
      primaryKey: _pk,
      unique: _unique,
      uniqueNullsNotDistinct: _nnd,
      check: _check,
      references: _references,
      ...kept
    } = definition
    const target: ColumnDefinitionNode = { ...kept, name: column }
    for (const set of sets) {
      switch (set.type) {
        case "set_not_null":
          target.notNull = true
          break
        case "drop_not_null":
          delete target.notNull
          break
        case "set_default":
          target.defaultTo = set.value
          break
        case "drop_default":
          delete target.defaultTo
          break
        case "set_on_update_now":
          target.onUpdateNow = set.on
          break
        case "set_data_type":
          target.dataType = set.dataType
          if (set.collation === undefined) delete target.collation
          else target.collation = set.collation
          if (set.notNull === true) target.notNull = true
          else if (set.notNull === false) delete target.notNull
          break
      }
    }
    return `MODIFY COLUMN ${this.printColumnDef(target)}`
  }

  private printMssqlDropDefault(table: TableRefNode, column: string, n: number): string {
    const variable = `@sumak_drop_default_${n}`
    const literal = (s: string) => quoteStringLiteral(s, "mssql")
    const target = quoteTableRef(table.name, "mssql", table.schema)
    return (
      `DECLARE ${variable} nvarchar(max) = (SELECT N'ALTER TABLE ' + QUOTENAME(OBJECT_SCHEMA_NAME(dc.parent_object_id)) + N'.' + QUOTENAME(OBJECT_NAME(dc.parent_object_id)) + N' DROP CONSTRAINT ' + QUOTENAME(dc.name) ` +
      `FROM sys.default_constraints AS dc JOIN sys.columns AS c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id ` +
      `WHERE dc.parent_object_id = OBJECT_ID(${literal(target)}) AND c.name = ${literal(column)}); ` +
      `IF ${variable} IS NOT NULL EXEC sp_executesql ${variable}`
    )
  }

  private printMssqlDropPrimaryKey(table: TableRefNode): string {
    const literal = (s: string) => quoteStringLiteral(s, "mssql")
    const target = quoteTableRef(table.name, "mssql", table.schema)
    return (
      `DECLARE @sumak_pk nvarchar(max) = (SELECT ${literal(`ALTER TABLE ${target} DROP CONSTRAINT `)} + QUOTENAME(name) ` +
      `FROM sys.key_constraints WHERE parent_object_id = OBJECT_ID(${literal(target)}) AND type = 'PK'); ` +
      "IF @sumak_pk IS NOT NULL EXEC sp_executesql @sumak_pk"
    )
  }

  /** MySQL takes a default of a TEXT, BLOB or JSON column only as an expression in parentheses. */
  private printDefault(value: ExpressionNode, dataType: string): string {
    const printed = this.printExpr(value)
    if (this.dialect !== "mysql") return printed
    const precision = /^(?:datetime|timestamp)(\([1-6]\))$/i.exec(dataType)?.[1]
    if (precision !== undefined && MYSQL_NOW.test(printed)) return `CURRENT_TIMESTAMP${precision}`
    return MYSQL_EXPRESSION_DEFAULT.test(dataType) ? `(${printed})` : printed
  }

  private printAlterColumn(
    column: string,
    set: AlterColumnSet,
    definition?: ColumnDefinitionNode,
  ): string {
    const sqliteNullability =
      this.dialect === "sqlite" &&
      (set.type === "set_not_null" || set.type === "drop_not_null") &&
      supportsFeature(this.info, "ALTER_TABLE_CONSTRAINTS")
    if (!sqliteNullability) assertFeature(this.info, "ALTER_COLUMN")
    const col = quoteIdentifier(column, this.dialect)

    if (
      set.type === "add_identity" ||
      set.type === "set_identity" ||
      set.type === "drop_identity"
    ) {
      if (this.dialect !== "pg") {
        throw unsupportedForm(
          this.info,
          this.dialect === "mssql"
            ? `ALTER COLUMN ${column} identity (SQL Server cannot add or change an IDENTITY in place: rebuild the table)`
            : `identity column "${column}" (use serial() for an auto-increment column)`,
          ["pg"],
        )
      }
      if (set.type === "add_identity") {
        return `ALTER COLUMN ${col} ADD ${this.printIdentity(set.identity, column)}`
      }
      if (set.type === "set_identity") {
        return `ALTER COLUMN ${col} SET GENERATED ${set.kind === "always" ? "ALWAYS" : "BY DEFAULT"}`
      }
      return `ALTER COLUMN ${col} DROP IDENTITY`
    }

    if (this.dialect === "mysql") {
      switch (set.type) {
        case "set_default":
          return `ALTER COLUMN ${col} SET DEFAULT ${this.printExpr(set.value)}`
        case "drop_default":
          // After DROP DEFAULT an INSERT has to name even a nullable column.
          return definition === undefined || definition.notNull || definition.primaryKey
            ? `ALTER COLUMN ${col} DROP DEFAULT`
            : `ALTER COLUMN ${col} SET DEFAULT NULL`
        case "set_not_null":
        case "drop_not_null":
        case "set_data_type":
        case "set_comment":
        case "set_on_update_now":
          throw unsupportedForm(
            this.info,
            `ALTER COLUMN ${set.type} (MySQL needs MODIFY COLUMN with the full column definition, which this action does not carry)`,
            set.type === "set_comment" || set.type === "set_on_update_now" ? [] : ["pg"],
          )
      }
    }
    if (set.type === "set_on_update_now") {
      throw unsupportedFeature(this.info, "ON_UPDATE_NOW", `onUpdateNow() on "${column}"`)
    }

    if (this.dialect === "mssql") {
      switch (set.type) {
        case "set_data_type": {
          const type = mapColumnType(
            "mssql",
            set.dataType,
            set.dialectTypes,
            definition === undefined ? undefined : shapeOf(definition),
          ).type
          validateDataType(type)
          const notNull = set.notNull ?? (definition ? definition.notNull === true : undefined)
          if (notNull === undefined) {
            throw unsupportedForm(
              this.info,
              "ALTER COLUMN set_data_type without notNull (SQL Server would reset the column to nullable)",
              ["pg"],
            )
          }
          return ["ALTER COLUMN", col, type, ...this.collate(column, set.collation)]
            .concat(notNull ? "NOT NULL" : "NULL")
            .join(" ")
        }
        case "set_default":
          return `ADD DEFAULT ${this.printExpr(set.value)} FOR ${col}`
        case "set_not_null":
        case "drop_not_null":
          if (!definition) {
            throw unsupportedForm(
              this.info,
              `ALTER COLUMN ${set.type} (SQL Server needs the column type restated: ALTER COLUMN <type> [NOT] NULL; set \`definition\` on the alter_column action)`,
              ["pg"],
            )
          }
          const type = mapColumnType(
            "mssql",
            definition.dataType,
            definition.dialectTypes,
            shapeOf(definition),
          ).type
          validateDataType(type)
          return ["ALTER COLUMN", col, type, ...this.collate(column, definition.collation)]
            .concat(set.type === "set_not_null" ? "NOT NULL" : "NULL")
            .join(" ")
        case "drop_default":
          throw unsupportedForm(
            this.info,
            "ALTER COLUMN drop_default must go through ALTER TABLE printing",
          )
        case "set_comment":
          throw unsupportedForm(
            this.info,
            "ALTER COLUMN set_comment (SQL Server stores comments as extended properties; use a comment_on node)",
            ["mysql", "mariadb"],
          )
      }
    }

    const sub: string[] = ["ALTER COLUMN", col]
    switch (set.type) {
      case "set_not_null":
        sub.push("SET NOT NULL")
        break
      case "drop_not_null":
        sub.push("DROP NOT NULL")
        break
      case "set_default":
        sub.push("SET DEFAULT", this.printExpr(set.value))
        break
      case "drop_default":
        sub.push("DROP DEFAULT")
        break
      case "set_data_type": {
        const type =
          set.dialectTypes === undefined
            ? set.dataType
            : mapColumnType(this.dialect, set.dataType, set.dialectTypes).type
        validateDataType(type)
        sub.push("SET DATA TYPE", type, ...this.collate(column, set.collation))
        if (set.using) sub.push("USING", this.printExpr(set.using))
        break
      }
      case "set_comment":
        throw unsupportedForm(
          this.info,
          "ALTER COLUMN set_comment (only MySQL stores a column comment in the column definition)",
          ["mysql", "mariadb"],
        )
    }
    return sub.join(" ")
  }

  private printDropTable(node: DropTableNode): string {
    const parts: string[] = ["DROP TABLE"]
    if (node.ifExists) parts.push("IF EXISTS")
    parts.push(quoteTableRef(node.table.name, this.dialect, node.table.schema))
    if (node.cascade) {
      if (this.dialect === "sqlite" || this.dialect === "mssql") {
        throw unsupportedFeature(this.info, "CASCADE_DROP", "DROP TABLE ... CASCADE")
      }
      parts.push("CASCADE")
    }
    return parts.join(" ")
  }

  private printCreateIndex(node: CreateIndexNode): string {
    if (node.definition !== undefined && this.dialect === "pg") return node.definition
    this.guardIfNotExistsOnMssql("CREATE INDEX", node.ifNotExists, ["pg", "mariadb", "sqlite"])
    const parts: string[] = ["CREATE"]
    if (node.unique) parts.push("UNIQUE")
    parts.push("INDEX")
    if (node.concurrently && this.dialect === "pg") {
      if (node.ifNotExists) {
        throw new InvalidDdlError(
          "CREATE INDEX: CONCURRENTLY and IF NOT EXISTS cannot be combined, because a build that failed leaves an INVALID index that IF NOT EXISTS would keep.",
        )
      }
      parts.push("CONCURRENTLY")
    }
    if (node.ifNotExists) parts.push("IF NOT EXISTS")
    parts.push(quoteIdentifier(node.name, this.dialect))
    parts.push("ON", quoteTableRef(node.table, this.dialect, node.schema))

    if (node.using !== undefined) assertFeature(this.info, "INDEX_METHOD")
    if (node.using !== undefined && this.dialect === "pg") {
      validateFunctionName(node.using)
      parts.push("USING", node.using)
    }

    if (node.columns.length > 0) {
      parts.push(`(${node.columns.map((c) => this.printIndexColumn(c)).join(", ")})`)
    }

    if (node.using !== undefined && this.dialect === "mysql") {
      const method = node.using.toUpperCase()
      if (method !== "BTREE" && method !== "HASH") {
        throw new InvalidDdlError(
          `CREATE INDEX: MySQL index method must be BTREE or HASH, got "${node.using}"`,
        )
      }
      parts.push("USING", method)
    }

    if (node.include !== undefined && node.include.length > 0) {
      assertFeature(this.info, "INDEX_INCLUDE")
      parts.push(
        `INCLUDE (${node.include.map((c) => quoteIdentifier(c, this.dialect)).join(", ")})`,
      )
    }

    if (node.with !== undefined && Object.keys(node.with).length > 0) {
      assertFeature(this.info, "INDEX_STORAGE_PARAMS")
      const params = Object.entries(node.with).map(([key, value]) => {
        validateFunctionName(key)
        return `${key} = ${this.printStorageValue(key, value)}`
      })
      parts.push(`WITH (${params.join(", ")})`)
    }

    if (node.where) {
      assertFeature(this.info, "PARTIAL_INDEX")
      parts.push(
        "WHERE",
        this.dialect === "mssql"
          ? this.printFilter(node.name, node.where)
          : this.printExpr(node.where),
      )
    }
    return parts.join(" ")
  }

  /**
   * The predicate of a SQL Server filtered index: a column against constants, joined by AND, and no
   * parameter. Raw SQL is printed as it is.
   */
  private printFilter(index: string, node: ExpressionNode): string {
    const refuse = (): never => {
      throw new InvalidDdlError(
        `CREATE INDEX "${index}": SQL Server filters an index by a column compared with a constant, by IN and by IS NULL, joined by AND. Write the WHERE in one of these forms.`,
      )
    }
    const column = (e: ExpressionNode): string =>
      e.type === "column_ref" ? quoteIdentifier(e.column, "mssql") : refuse()
    const constant = (e: ExpressionNode): string => {
      if (e.type === "raw") return this.printExpr(e)
      const value = e.type === "literal" || e.type === "param" ? e.value : undefined
      if (typeof value === "bigint") return String(value)
      return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
        ? this.printExpr({ type: "literal", value })
        : refuse()
    }
    const conjunct = (e: ExpressionNode): string => {
      if (e.type === "raw") return this.printExpr(e)
      if (e.type === "is_null") return `${column(e.expr)} IS${e.negated ? " NOT" : ""} NULL`
      if (e.type === "in" && !e.negated && Array.isArray(e.values) && e.values.length > 0) {
        return `${column(e.expr)} IN (${e.values.map(constant).join(", ")})`
      }
      if (e.type !== "binary_op") return refuse()
      if (e.op === "AND") return `${conjunct(e.left)} AND ${conjunct(e.right)}`
      return FILTER_OPERATORS.has(e.op)
        ? `${column(e.left)} ${e.op === "!=" ? "<>" : e.op} ${constant(e.right)}`
        : refuse()
    }
    return conjunct(node)
  }

  /** Count the rows that have a NULL in `column`, which SET NOT NULL would refuse. */
  printNullCount(table: TableRefNode, column: string): CompiledQuery {
    return {
      sql: `SELECT ${this.countAll()} AS n FROM ${quoteTableRef(table.name, this.dialect, table.schema)} WHERE ${quoteIdentifier(column, this.dialect)} IS NULL`,
      params: [],
    }
  }

  /** Count the keys that more than one row has, which a unique constraint or index would refuse. */
  printDuplicateCount(
    table: TableRefNode,
    columns: readonly IndexColumnNode[],
    opts: { readonly nullsEqual: boolean; readonly where?: ExpressionNode },
  ): CompiledQuery {
    this.params = []
    const keys = columns.map(({ direction: _direction, nulls: _nulls, opclass: _opclass, ...c }) =>
      c.prefix === undefined || c.column === undefined
        ? this.printIndexColumn(c)
        : `LEFT(${quoteIdentifier(c.column, this.dialect)}, ${c.prefix})`,
    )
    const conditions = opts.nullsEqual ? [] : keys.map((k) => `${k} IS NOT NULL`)
    if (opts.where !== undefined) conditions.push(`(${this.printExpr(opts.where)})`)
    const where = conditions.length === 0 ? "" : ` WHERE ${conditions.join(" AND ")}`
    return {
      sql: `SELECT ${this.countAll()} AS n FROM (SELECT 1 AS one FROM ${quoteTableRef(table.name, this.dialect, table.schema)}${where} GROUP BY ${keys.join(", ")} HAVING count(*) > 1) AS d`,
      params: [...this.params],
    }
  }

  private countAll(): string {
    return this.dialect === "mssql" ? "COUNT_BIG(*)" : "count(*)"
  }

  private printIndexColumn(c: IndexColumnNode): string {
    if ((c.column === undefined) === (c.expression === undefined)) {
      throw new InvalidDdlError(
        "CREATE INDEX: an index column has exactly one of column and expression",
      )
    }
    let s: string
    if (c.expression !== undefined) {
      assertFeature(this.info, "INDEX_EXPRESSIONS")
      s = `(${this.printExpr(c.expression)})`
    } else {
      s = quoteIdentifier(c.column!, this.dialect)
    }
    if (c.prefix !== undefined) {
      assertFeature(this.info, "INDEX_PREFIX_LENGTH")
      if (c.expression !== undefined || !Number.isSafeInteger(c.prefix) || c.prefix < 1) {
        throw new InvalidDdlError(
          "CREATE INDEX: prefix is a positive integer length of a column, not of an expression",
        )
      }
      s += `(${c.prefix})`
    }
    if (c.collate !== undefined) {
      assertFeature(this.info, "INDEX_COLLATE")
      s += ` COLLATE ${this.quoteIndexName(c.collate)}`
    }
    if (c.opclass !== undefined) {
      assertFeature(this.info, "INDEX_OPCLASS")
      s += ` ${this.quoteIndexName(c.opclass)}`
    }
    if (c.direction) s += ` ${c.direction}`
    if (c.nulls !== undefined) {
      assertFeature(this.info, "INDEX_NULLS_ORDER")
      s += c.nulls === "first" ? " NULLS FIRST" : " NULLS LAST"
    }
    return s
  }

  private quoteIndexName(name: string): string {
    const parts = name.split(".")
    if (parts.length > 2 || parts.some((p) => p === "")) {
      throw new InvalidDdlError(`CREATE INDEX: "${name}" is not an identifier or schema.identifier`)
    }
    return parts.map((p) => quoteIdentifier(p, this.dialect)).join(".")
  }

  private printStorageValue(key: string, value: string | number | boolean): string {
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new InvalidDdlError(`CREATE INDEX: storage parameter "${key}" must be finite`)
      }
      return String(value)
    }
    if (typeof value === "boolean") return value ? "true" : "false"
    return quoteStringLiteral(value, this.dialect)
  }

  private printDropIndex(node: DropIndexNode): string {
    const parts: string[] = ["DROP INDEX"]
    if (node.concurrently && this.dialect === "pg") {
      if (node.cascade) {
        throw new InvalidDdlError("DROP INDEX: PostgreSQL has no CASCADE with CONCURRENTLY.")
      }
      parts.push("CONCURRENTLY")
    }
    if (node.ifExists && this.dialect !== "mysql") parts.push("IF EXISTS")
    parts.push(
      this.dialect === "pg" || this.dialect === "sqlite"
        ? quoteTableRef(node.name, this.dialect, node.schema)
        : quoteIdentifier(node.name, this.dialect),
    )
    // `DROP INDEX <name> ON <table>` is MySQL / MSSQL syntax. PG and
    // SQLite reject the `ON <table>` clause at parse time — the index
    // name is globally unique there. We silently ignore `node.table`
    // on those dialects so a dialect-agnostic diff plan replays.
    if (node.table && (this.dialect === "mysql" || this.dialect === "mssql")) {
      parts.push("ON", quoteTableRef(node.table, this.dialect, node.schema))
    }
    if (node.cascade) {
      // `DROP INDEX ... CASCADE` is PG-only. SQLite allows no cascade;
      // MySQL / MSSQL both reject it at parse time.
      if (this.dialect !== "pg") {
        throw unsupportedFeature(this.info, "CASCADE_DROP", "DROP INDEX ... CASCADE")
      }
      parts.push("CASCADE")
    }
    return parts.join(" ")
  }

  private printCreateView(node: CreateViewNode): string {
    if ((node.orReplace || node.orAlter) && node.ifNotExists) {
      // PG / MySQL reject the combination; most dialects treat the two
      // as mutually exclusive. Catch it at print time rather than ship
      // a statement the database will refuse.
      throw new InvalidDdlError(
        "CREATE VIEW: OR REPLACE / OR ALTER and IF NOT EXISTS are mutually exclusive — " +
          "pick one (OR REPLACE/ALTER overwrites, IF NOT EXISTS leaves the existing view).",
      )
    }
    if (node.orReplace && node.orAlter) {
      // The two flags are mutually exclusive — `orReplace` is the
      // PG/MySQL form, `orAlter` is the MSSQL form. Setting both is
      // a builder-side mistake (e.g. chaining both methods).
      throw new InvalidDdlError(
        "CREATE VIEW: .orReplace() (PG/MySQL) and .orAlter() (MSSQL) " +
          "are mutually exclusive — pick the one matching your dialect.",
      )
    }
    if (node.orReplace) {
      // SQL Server has no `OR REPLACE` keyword at all. SQLite likewise
      // has no `OR REPLACE` form for views. PG / MySQL emit the
      // standard syntax. MSSQL users want `.orAlter()` (which compiles
      // to `CREATE OR ALTER VIEW`); SQLite users need DROP+CREATE.
      if (this.dialect === "mssql") {
        throw unsupportedFeature(
          this.info,
          "OR_REPLACE_VIEW",
          undefined,
          "Use `.orAlter()`, which prints CREATE OR ALTER VIEW.",
        )
      }
      if (this.dialect === "sqlite") {
        throw unsupportedFeature(
          this.info,
          "OR_REPLACE_VIEW",
          undefined,
          "Use DROP VIEW IF EXISTS and CREATE VIEW, or CREATE VIEW IF NOT EXISTS.",
        )
      }
    }
    if (node.orAlter && this.dialect !== "mssql") {
      // `OR ALTER` is SQL-Server-specific (since 2016 SP1). PG / MySQL
      // use `OR REPLACE`; SQLite has neither. Reject loudly so the
      // builder caller knows to pick the right method per dialect.
      throw unsupportedForm(
        this.info,
        `CREATE OR ALTER VIEW (MSSQL-only — use .orReplace() on PG/MySQL${
          this.dialect === "sqlite" ? ", or DROP VIEW IF EXISTS + CREATE VIEW on SQLite" : ""
        })`,
        ["mssql"],
      )
    }
    if (node.materialized && this.dialect !== "pg") {
      // PG and Oracle support materialized views; MySQL / SQLite / MSSQL
      // do not. Refuse instead of emitting a statement the driver rejects.
      throw unsupportedFeature(
        this.info,
        "MATERIALIZED_VIEW",
        undefined,
        "Use a regular view, or a table that you refresh.",
      )
    }

    const parts: string[] = node.orAlter ? ["CREATE OR ALTER"] : ["CREATE"]
    if (node.orReplace) parts.push("OR REPLACE")
    if (node.temporary) parts.push("TEMPORARY")
    if (node.materialized) parts.push("MATERIALIZED")
    parts.push("VIEW")
    this.guardIfNotExistsOnMssql("CREATE VIEW", node.ifNotExists, ["mariadb", "sqlite"])
    if (node.ifNotExists) parts.push("IF NOT EXISTS")

    const viewName = node.schema
      ? `${quoteIdentifier(node.schema, this.dialect)}.${quoteIdentifier(node.name, this.dialect)}`
      : quoteIdentifier(node.name, this.dialect)
    parts.push(viewName)

    if (node.columns && node.columns.length > 0) {
      parts.push(`(${node.columns.map((c) => quoteIdentifier(c, this.dialect)).join(", ")})`)
    }

    parts.push("AS", this.viewQuery(node))

    // `WITH [NO] DATA` — PG MATERIALIZED VIEW only. The default at PG
    // is `WITH DATA` (populate at creation); we only emit the explicit
    // tail when the user opted into `WITH NO DATA`. Silently dropped
    // on non-materialized views and non-PG dialects: a plain VIEW has
    // no storage to populate, so the clause is meaningless.
    if (node.materialized && this.dialect === "pg" && node.withData === false) {
      parts.push("WITH NO DATA")
    }
    return parts.join(" ")
  }

  private viewQuery(node: CreateViewNode): string {
    if (node.asSelect) return this.renderSelect(node.asSelect)
    if (node.asRaw) return this.printExpr(node.asRaw)
    throw new InvalidDdlError(
      `CREATE VIEW "${node.name}" requires an AS SELECT clause. ` +
        "Call .asSelect(query) on the view builder before compiling.",
    )
  }

  private printRefreshMaterializedView(node: RefreshMaterializedViewNode): string {
    // `REFRESH MATERIALIZED VIEW` is PG-only — MySQL / SQLite / MSSQL
    // have no materialized views in the first place. Refuse via the
    // matrix rather than emit SQL the driver rejects at parse.
    assertFeature(this.info, "MATERIALIZED_VIEW")
    const parts: string[] = ["REFRESH MATERIALIZED VIEW"]
    if (node.concurrently) {
      // `CONCURRENTLY` requires a UNIQUE index on the view's projected
      // rows; without it PG raises at execution time, not at parse. We
      // don't have the catalog to check that here, so emit the keyword
      // verbatim and let PG surface the runtime error.
      assertFeature(this.info, "MATERIALIZED_VIEW_CONCURRENT_REFRESH")
      parts.push("CONCURRENTLY")
    }
    const viewName = node.schema
      ? `${quoteIdentifier(node.schema, this.dialect)}.${quoteIdentifier(node.name, this.dialect)}`
      : quoteIdentifier(node.name, this.dialect)
    parts.push(viewName)
    if (node.withData === false) {
      // `WITH NO DATA` — empties the view's storage after the refresh.
      // Mutually exclusive with `CONCURRENTLY` at the PG side (the
      // concurrent path is precisely "swap new data in"); the driver
      // surfaces that conflict directly, so we don't pre-empt it here.
      parts.push("WITH NO DATA")
    }
    return parts.join(" ")
  }

  /**
   * Render a SELECT using the injected callback, merging its params into the
   * DDL output. Throws if no callback was wired up — the bare string stub was
   * a silent data-corruption bug.
   */
  renderSelect(node: SelectNode): string {
    if (!this.selectPrinter) {
      throw new InternalError(
        "DDLPrinter has no SELECT printer for CREATE TABLE ... AS SELECT / CREATE VIEW AS",
      )
    }
    const query = this.dialect === "mssql" ? withoutTopLevelOrder(node) : node
    const rendered = withTextCounts(() => this.selectPrinter!(query))
    this.params.push(...rendered.params)
    return rendered.sql
  }

  private printDropView(node: DropViewNode): string {
    const parts: string[] = ["DROP"]
    if (node.materialized) parts.push("MATERIALIZED")
    parts.push("VIEW")
    if (node.ifExists) parts.push("IF EXISTS")
    parts.push(quoteIdentifier(node.name, this.dialect))
    if (node.cascade) {
      // `DROP VIEW ... CASCADE` is PG-only. SQLite allows no cascade;
      // MySQL / MSSQL reject the keyword entirely.
      if (this.dialect !== "pg") {
        throw unsupportedFeature(this.info, "CASCADE_DROP", "DROP VIEW ... CASCADE")
      }
      parts.push("CASCADE")
    }
    return parts.join(" ")
  }

  private printTruncateTable(node: TruncateTableNode): string {
    if (this.dialect === "sqlite") {
      // SQLite has no TRUNCATE TABLE — DELETE FROM is the workaround.
      // Note the semantic gap: TRUNCATE doesn't fire row triggers and
      // can be non-transactional, while DELETE FROM fires triggers and
      // is fully transactional. SQLite 3.6.5+ does optimise an
      // unconditional `DELETE FROM tab` to a TRUNCATE-like fast path
      // internally, so the perf characteristics are usually close, but
      // we refuse rather than silently rewrite — the caller should
      // make that choice explicitly.
      throw unsupportedFeature(
        this.info,
        "TRUNCATE_TABLE",
        undefined,
        "Use `db.deleteFrom(t).allRows()`.",
      )
    }
    if (node.tables.length === 0) {
      throw new InvalidDdlError("TRUNCATE TABLE requires at least one table.")
    }
    if (node.cascade && node.restrict) {
      throw new InvalidDdlError(
        "TRUNCATE TABLE: cascade and restrict are mutually exclusive — set only one.",
      )
    }
    if (node.restartIdentity && node.continueIdentity) {
      throw new InvalidDdlError(
        "TRUNCATE TABLE: restartIdentity and continueIdentity are mutually exclusive — set only one.",
      )
    }

    // Multi-table is PG-only. MySQL / MSSQL accept exactly one table
    // per statement; refuse before we render any partial SQL.
    const isPg = this.dialect === "pg"
    if (node.tables.length > 1 && !isPg) {
      throw unsupportedFeature(
        this.info,
        "TRUNCATE_PG_OPTIONS",
        "TRUNCATE TABLE with multiple tables",
        "Print one statement per table.",
      )
    }

    // All PG-specific modifiers refuse on MySQL / MSSQL with a hint at
    // the right escape hatch.
    if (!isPg) {
      if (node.only) {
        throw unsupportedFeature(
          this.info,
          "TRUNCATE_PG_OPTIONS",
          "TRUNCATE ONLY",
          "Leave it out: only PostgreSQL has table inheritance.",
        )
      }
      if (node.restartIdentity) {
        throw unsupportedFeature(
          this.info,
          "TRUNCATE_PG_OPTIONS",
          "TRUNCATE ... RESTART IDENTITY",
          this.dialect === "mssql"
            ? "Leave it out: TRUNCATE resets the identity, and DBCC CHECKIDENT sets another value."
            : "Leave it out: TRUNCATE resets the counter, and ALTER TABLE … AUTO_INCREMENT = n sets another value.",
        )
      }
      if (node.continueIdentity) {
        throw unsupportedFeature(
          this.info,
          "TRUNCATE_PG_OPTIONS",
          "TRUNCATE ... CONTINUE IDENTITY",
          "TRUNCATE always resets the counter here; `db.deleteFrom(t).allRows()` keeps it.",
        )
      }
      if (node.cascade) {
        throw unsupportedFeature(
          this.info,
          "TRUNCATE_PG_OPTIONS",
          "TRUNCATE ... CASCADE",
          "Empty the dependent tables first.",
        )
      }
      if (node.restrict) {
        throw unsupportedFeature(
          this.info,
          "TRUNCATE_PG_OPTIONS",
          "TRUNCATE ... RESTRICT",
          "Leave it out: it is the default.",
        )
      }
    }

    const parts: string[] = ["TRUNCATE TABLE"]
    if (node.only) parts.push("ONLY")
    const refs = node.tables.map((t) => quoteTableRef(t.name, this.dialect, t.schema))
    parts.push(refs.join(", "))
    // CONTINUE IDENTITY / RESTRICT are SQL defaults — omit when set so
    // the emitted SQL is compact. RESTART IDENTITY and CASCADE are
    // emitted explicitly when set.
    if (node.restartIdentity) parts.push("RESTART IDENTITY")
    if (node.cascade) parts.push("CASCADE")
    return parts.join(" ")
  }

  private printCommentOn(node: CommentNode): string {
    if (this.dialect === "mssql") return this.printMssqlComment(node)
    if (this.dialect === "sqlite") assertFeature(this.info, "OBJECT_COMMENTS")
    const literal = node.comment === null ? "NULL" : quoteStringLiteral(node.comment, this.dialect)

    if (this.dialect === "pg") {
      if (node.target === "table") {
        return `COMMENT ON TABLE ${quoteTableRef(node.tableName, this.dialect, node.schema)} IS ${literal}`
      }
      // Column comment: requires the column name.
      if (!node.columnName) {
        throw new InvalidDdlError(
          "CommentNode target='column' requires columnName — got undefined.",
        )
      }
      return `COMMENT ON COLUMN ${quoteTableRef(node.tableName, this.dialect, node.schema)}.${quoteIdentifier(node.columnName, this.dialect)} IS ${literal}`
    }

    // MySQL path. For table comments the idiomatic form is `ALTER
    // TABLE … COMMENT = '…'`. For column comments MySQL has no
    // standalone statement — `ALTER TABLE … MODIFY COLUMN <col> <type>
    // COMMENT '…'` requires knowing the column's current type, which
    // we don't carry through to this layer. Refuse at print time and
    // point the caller at the inline form on CREATE TABLE / the
    // typed-builder ALTER COLUMN path (future work).
    if (node.target === "table") {
      const valueLiteral =
        node.comment === null ? "''" : quoteStringLiteral(node.comment, this.dialect)
      return `ALTER TABLE ${quoteTableRef(node.tableName, this.dialect, node.schema)} COMMENT = ${valueLiteral}`
    }
    throw unsupportedForm(
      this.info,
      "standalone COMMENT ON COLUMN (MySQL requires ALTER TABLE … MODIFY COLUMN <name> <type> COMMENT '…' with the column's full type; use the inline `.comment(\"…\")` form on the column when defining the table instead)",
      ["pg", "mssql"],
    )
  }

  private printMssqlComment(node: CommentNode): string {
    const lit = (s: string): string => quoteStringLiteral(s, "mssql")
    if (node.target === "column" && !node.columnName) {
      throw new InvalidDdlError("CommentNode target='column' requires columnName — got undefined.")
    }
    const proc =
      node.comment === null
        ? "sp_dropextendedproperty"
        : node.replaces
          ? "sp_updateextendedproperty"
          : "sp_addextendedproperty"
    const args = [
      `@name = N'MS_Description'`,
      ...(node.comment === null ? [] : [`@value = ${lit(node.comment)}`]),
      `@level0type = N'SCHEMA'`,
      `@level0name = ${lit(node.schema ?? "dbo")}`,
      `@level1type = N'TABLE'`,
      `@level1name = ${lit(node.tableName)}`,
      ...(node.target === "column"
        ? [`@level2type = N'COLUMN'`, `@level2name = ${lit(node.columnName!)}`]
        : []),
    ]
    return `EXEC ${proc} ${args.join(", ")}`
  }

  /** Shared schema-qualified name helper. */
  qualifiedName(name: string, schema?: string): string {
    return schema
      ? `${quoteIdentifier(schema, this.dialect)}.${quoteIdentifier(name, this.dialect)}`
      : quoteIdentifier(name, this.dialect)
  }

  /** Raw SQL may hold an OR, which binds weaker than the AND or NOT around it. */
  private printOperand(node: import("../ast/nodes.ts").ExpressionNode, op: string): string {
    const printed = this.printExpr(node)
    return node.type === "raw" && (op === "AND" || op === "NOT") ? `(${printed})` : printed
  }

  printExpr(node: import("../ast/nodes.ts").ExpressionNode): string {
    // DDL expression contexts: CHECK, DEFAULT, GENERATED ALWAYS AS,
    // partial-index WHERE. None of these go through param binding —
    // whatever this returns is spliced into emitted DDL verbatim.
    switch (node.type) {
      case "literal":
        if (node.value === null) return "NULL"
        if (typeof node.value === "boolean") {
          // SQL Server has no boolean type — emit 1/0 (BIT domain).
          if (this.dialect === "mssql") return node.value ? "1" : "0"
          return node.value ? "TRUE" : "FALSE"
        }
        if (typeof node.value === "number") return String(node.value)
        return quoteStringLiteral(String(node.value), this.dialect)
      case "raw": {
        const bind = (value: unknown): string => {
          this.params.push(bindParam(value, this.params.length + 1, this.dialect))
          return formatParam(this.params.length - 1, this.dialect)
        }
        if (!hasParamSentinel(node.sql)) for (const value of node.params) bind(value)
        return resolveRawSentinels(node.sql, this.dialect, {
          param: (i) => bind(node.params[i]),
          expr: (i) => this.printExpr(node.exprs![i]!),
          literal: (value) => this.printExpr({ type: "literal", value }),
        })
      }
      case "column_ref":
        return node.table
          ? `${quoteIdentifier(node.table, this.dialect)}.${quoteIdentifier(node.column, this.dialect)}`
          : quoteIdentifier(node.column, this.dialect)
      case "function_call": {
        // `BasePrinter.printFunctionCall` validates the name; DDL used
        // to skip that, letting arbitrary strings through a DEFAULT /
        // CHECK clause. Mirror the validation so a hand-crafted AST
        // with `fn("foo(); DROP …", [])` cannot corrupt DDL output.
        // Schema-qualified names arrive as `"schema"."fn"` — that
        // already-quoted form fails `validateFunctionName` (which only
        // accepts bare identifiers), so we route those through verbatim
        // when the prefix is a well-formed quoted-pair.
        const QUALIFIED_RE = /^"([^"]+)"\."([^"]+)"$/
        if (QUALIFIED_RE.test(node.name)) {
          return `${node.name}(${node.args.map((a) => this.printExpr(a)).join(", ")})`
        }
        validateFunctionName(node.name)
        const { rules } = node
        if (rules !== undefined) assertFeature(this.info, rules.feature)
        const args = node.args.map((a) => this.printExpr(a))
        if (rules?.operator !== undefined) {
          validateOperator(rules.operator)
          return `(${args.join(` ${rules.operator} `)})`
        }
        const call = `${node.name}(${args.join(", ")})`
        return rules?.castTo === undefined ? call : `CAST(${call} AS ${rules.castTo})`
      }
      case "param": {
        // A bound parameter inside a DDL expression context — the body
        // of a CREATE FUNCTION, a trigger's WHEN clause, a DEFAULT
        // expression that wraps `val(...)` then somehow gets a `param`
        // injected. DDL is a one-shot compile (no per-row binding), but
        // the dialect's placeholder syntax (`$1` / `?` / `@p0`) is what
        // the driver expects, so push the param and emit the matching
        // placeholder. Keeps the param-binding contract consistent
        // between DML and DDL.
        this.params.push(bindParam(node.value, this.params.length + 1, this.dialect))
        const idx = this.params.length
        return this.dialect === "pg" ? `$${idx}` : "?"
      }
      case "binary_op":
        return `(${this.printOperand(node.left, node.op)} ${node.op} ${this.printOperand(node.right, node.op)})`
      case "unary_op":
        return node.position === "postfix"
          ? `(${this.printExpr(node.operand)} ${node.op})`
          : `(${node.op} ${this.printOperand(node.operand, node.op)})`
      case "is_null":
        return `(${this.printExpr(node.expr)} IS${node.negated ? " NOT" : ""} NULL)`
      case "is_json": {
        const neg = node.negated ? " NOT" : ""
        const kind =
          node.kind === undefined
            ? ""
            : node.kind === "value"
              ? " VALUE"
              : node.kind === "scalar"
                ? " SCALAR"
                : node.kind === "array"
                  ? " ARRAY"
                  : " OBJECT"
        return `(${this.printExpr(node.expr)} IS${neg} JSON${kind})`
      }
      case "between": {
        const neg = node.negated ? "NOT " : ""
        return `(${this.printExpr(node.expr)} ${neg}BETWEEN ${this.printExpr(node.low)} AND ${this.printExpr(node.high)})`
      }
      case "in": {
        if (!Array.isArray(node.values)) {
          // Subquery IN is not supportable in a DDL expression context
          // without bringing the full BasePrinter.printSelect pipeline
          // along — refuse and point at raw SQL.
          throw new InvalidDdlError(
            "DDLPrinter: IN (subquery) is not supported in DDL contexts — use raw SQL.",
          )
        }
        const neg = node.negated ? "NOT " : ""
        const vals = node.values.map((v) => this.printExpr(v)).join(", ")
        return `(${this.printExpr(node.expr)} ${neg}IN (${vals}))`
      }
      default:
        // Refuse unknown expression types in DDL rather than emit `(?)`
        // (which becomes a literal question-mark in the SQL text and
        // either breaks the driver or — worse — silently binds an
        // unrelated parameter). Pushes the user at a supported form.
        throw new InvalidDdlError(
          `DDLPrinter does not support expression type "${(node as { type: string }).type}" ` +
            "in DDL contexts (CHECK/DEFAULT/WHERE). Use sql`<raw sql>` via sql.unsafe() for complex expressions.",
        )
    }
  }
}
