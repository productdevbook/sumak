import type {
  AlterPolicyNode,
  AlterSequenceNode,
  AlterColumnSet,
  AlterTableNode,
  AlterTypeAddValueNode,
  AlterTypeRenameNode,
  AlterTypeRenameValueNode,
  AnalyzeNode,
  ColumnDefinitionNode,
  CommentNode,
  CopyNode,
  CreateDomainNode,
  CreateExtensionNode,
  CreateFunctionNode,
  CreateIndexNode,
  CreatePolicyNode,
  CreateSchemaNode,
  CreateSequenceNode,
  CreateTableNode,
  CreateTriggerNode,
  CreateTypeEnumNode,
  CreateViewNode,
  DDLNode,
  DropDomainNode,
  DropExtensionNode,
  DropFunctionNode,
  DropIndexNode,
  DropPolicyNode,
  DropSchemaNode,
  DropSequenceNode,
  DropTableNode,
  DropTriggerNode,
  DropTypeNode,
  DropViewNode,
  ExcludeConstraintNode,
  ForeignKeyConstraintNode,
  FunctionArg,
  IndexColumnNode,
  ListenNode,
  LockTableNode,
  NotifyNode,
  RefreshMaterializedViewNode,
  ReindexNode,
  ResetIdentityNode,
  TableConstraintNode,
  PlpgsqlStatement,
  RebuildCopyNode,
  RebuildObjectNode,
  RebuildSequenceNode,
  StatementBlockNode,
  TruncateTableNode,
  UnlistenNode,
  VacuumNode,
} from "../ast/ddl-nodes.ts"
import { isStatementBlock } from "../ast/ddl-nodes.ts"
import { createSelectNode } from "../ast/nodes.ts"
import type { ASTNode, ExpressionNode, SelectNode, TableRefNode } from "../ast/nodes.ts"
import { assertFeature, supportsFeature } from "../dialect/features.ts"
import type { DialectLike } from "../dialect/types.ts"
import { UnsupportedDialectFeatureError, InternalError, InvalidDdlError } from "../errors.ts"
import { outputName } from "../query/map-names.ts"
import type { IdentityDef } from "../schema/column.ts"
import type { CompiledQuery, SQLDialect } from "../types.ts"
import { bindParam } from "../utils/bind.ts"
import { columnConstraintName } from "../utils/constraint-name.ts"
import { quoteIdentifier, quoteTableRef } from "../utils/identifier.ts"
import { formatParam } from "../utils/param.ts"
import { hasParamSentinel, resolveRawSentinels } from "../utils/raw-sentinel.ts"
import {
  quoteStringLiteral,
  validateDataType,
  validateExtensionName,
  validateExtensionVersion,
  validateFunctionName,
  validateOperator,
} from "../utils/security.ts"
import { printRoleNode } from "./ddl-roles.ts"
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

function dollarQuote(text: string): string {
  let tag = "$$"
  for (let i = 0; text.includes(tag); i++) tag = `$sumak${i}$`
  return `${tag}${text}${tag}`
}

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
    set.type === "set_comment"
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
  private dialect: SQLDialect
  private info: DialectLike
  private params: unknown[] = []
  private selectPrinter?: SelectPrinter

  constructor(dialect: SQLDialect, selectPrinter?: SelectPrinter, info?: DialectLike) {
    this.dialect = dialect
    this.info = info ?? dialect
    this.selectPrinter = selectPrinter
  }

  private isMariadb(): boolean {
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
          ? this.functionBody(part)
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
      case "reset_identity":
        return this.printResetIdentity(node)
      case "create_sequence":
        return this.printCreateSequence(node)
      case "drop_sequence":
        return this.printDropSequence(node)
      case "alter_sequence":
        return this.printAlterSequence(node)
      case "vacuum":
        return this.printVacuum(node)
      case "analyze":
        return this.printAnalyze(node)
      case "reindex":
        return this.printReindex(node)
      case "create_policy":
        return this.printCreatePolicy(node)
      case "drop_policy":
        return this.printDropPolicy(node)
      case "alter_policy":
        return this.printAlterPolicy(node)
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
        return this.printLockTable(node)
      case "copy":
        return this.printCopy(node)
      case "listen":
        return this.printListen(node)
      case "unlisten":
        return this.printUnlisten(node)
      case "notify":
        return this.printNotify(node)
      case "create_function":
        return this.printCreateFunction(node)
      case "drop_function":
        return this.printDropFunction(node)
      case "create_trigger":
        return this.printCreateTrigger(node)
      case "drop_trigger":
        return this.printDropTrigger(node)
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
  private guardIfNotExistsOnMssql(kind: string, ifNotExists: boolean | undefined): void {
    if (ifNotExists && this.dialect === "mssql") {
      throw new UnsupportedDialectFeatureError(
        "mssql",
        `${kind} IF NOT EXISTS — wrap in IF NOT EXISTS(SELECT * FROM sys.<catalog> WHERE name = '…') BEGIN … END`,
      )
    }
  }

  private printCreateSchema(node: CreateSchemaNode): string {
    this.guardIfNotExistsOnMssql("CREATE SCHEMA", node.ifNotExists)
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
    this.guardIfNotExistsOnMssql("CREATE TABLE", node.ifNotExists)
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
      throw new UnsupportedDialectFeatureError(
        this.dialect,
        "a table rebuild (only SQLite needs one; use ALTER TABLE)",
      )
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
      throw new UnsupportedDialectFeatureError(this.dialect, "resetting an identity sequence")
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
          throw new UnsupportedDialectFeatureError(
            "mssql",
            `GENERATED BY DEFAULT AS IDENTITY on "${column}" (an IDENTITY column refuses an explicit value; use generatedAlwaysAsIdentity())`,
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
          throw new UnsupportedDialectFeatureError(
            "mssql",
            `identity option ${unsupported[0] as string} on "${column}" (SQL Server takes startWith and incrementBy)`,
          )
        }
        return `IDENTITY(${identity.options.startWith ?? 1},${identity.options.incrementBy ?? 1})`
      }
      default:
        throw new UnsupportedDialectFeatureError(
          this.dialect,
          `identity column "${column}" (use serial() for an auto-increment column)`,
        )
    }
  }

  private printColumnDef(col: ColumnDefinitionNode, ctx?: ColumnContext): string {
    // Dialect-specific auto-increment keyword. Previously this method
    // only emitted on MySQL and silently dropped the flag on pg /
    // sqlite / mssql, shipping a plain PK column that required explicit
    // IDs at INSERT time. Each dialect has a different spelling; do
    // the translation here so `.autoIncrement()` behaves consistently.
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
    const parts: string[] = [quoteIdentifier(col.name, this.dialect), dataType]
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
          throw new UnsupportedDialectFeatureError(
            this.dialect,
            "UNIQUE NULLS NOT DISTINCT (PG 15+ only)",
          )
        }
        parts.push("UNIQUE NULLS NOT DISTINCT")
      } else if (named && this.dialect === "mysql") {
        ctx.tableLevel.push(
          this.printConstraint({
            type: "unique_constraint",
            name: columnConstraintName(ctx.table, col.name, "unique"),
            columns: [col.name],
          }),
        )
      } else if (named) {
        parts.push("CONSTRAINT", this.constraintName(ctx.table, col.name, "unique"), "UNIQUE")
      } else {
        parts.push("UNIQUE")
      }
    }
    if (col.defaultTo) parts.push("DEFAULT", this.printDefault(col.defaultTo, dataType))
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
    throw new UnsupportedDialectFeatureError(
      this.dialect,
      this.dialect === "sqlite"
        ? `auto-increment column "${col.name}" that is not the primary key (SQLite only auto-increments an INTEGER PRIMARY KEY; add .primaryKey())`
        : `auto-increment column "${col.name}" that is not a key (MySQL needs it in an index; add .primaryKey() or .unique())`,
    )
  }

  private unkeyable(column: string, type: string): UnsupportedDialectFeatureError {
    return new UnsupportedDialectFeatureError(
      this.dialect,
      `column "${column}" of type ${type} in a primary key or unique constraint (use varchar(n) for a column that is keyed)`,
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
        const cols = c.columns.map((col) => quoteIdentifier(col, this.dialect)).join(", ")
        if (c.nullsNotDistinct) {
          // PG 15+ `UNIQUE NULLS NOT DISTINCT` — treat NULLs as equal so
          // at most one row may have NULL in any of the columns. The
          // keyword goes BEFORE the column list per PG grammar.
          if (this.dialect !== "pg") {
            throw new UnsupportedDialectFeatureError(
              this.dialect,
              "UNIQUE NULLS NOT DISTINCT (PG 15+ only)",
            )
          }
          return `${namePrefix}UNIQUE NULLS NOT DISTINCT (${cols})`
        }
        return `${namePrefix}UNIQUE (${cols})`
      }
      case "check_constraint":
        return `${namePrefix}CHECK (${this.printExpr(c.expression)})${this.notValid(c)}`
      case "fk_constraint":
        return this.printForeignKeyConstraint(c, namePrefix) + this.notValid(c)
      case "exclude_constraint":
        return this.printExcludeConstraint(c, namePrefix)
    }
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
    return result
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
            throw new UnsupportedDialectFeatureError(this.dialect, "VALIDATE CONSTRAINT")
          }
          clauses.push(`VALIDATE CONSTRAINT ${quoteIdentifier(action.name, "pg")}`)
          break
        case "drop_primary_key":
          if (this.dialect !== "mssql") {
            throw new UnsupportedDialectFeatureError(
              this.dialect,
              "ALTER TABLE drop_primary_key without a name (drop the constraint by its name)",
            )
          }
          verbatim.add(clauses.length)
          clauses.push(this.printMssqlDropPrimaryKey(node.table))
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
      throw new UnsupportedDialectFeatureError(
        "mysql",
        `ALTER COLUMN ${sets[0]!.type} (MySQL needs MODIFY COLUMN with the full column definition; set \`definition\` on the alter_column action)`,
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
        case "set_data_type":
          target.dataType = set.dataType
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
    if (dataType === "datetime(6)" && MYSQL_NOW.test(printed)) return "CURRENT_TIMESTAMP(6)"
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
        throw new UnsupportedDialectFeatureError(
          this.dialect,
          this.dialect === "mssql"
            ? `ALTER COLUMN ${column} identity (SQL Server cannot add or change an IDENTITY in place: rebuild the table)`
            : `identity column "${column}" (use serial() for an auto-increment column)`,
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
          throw new UnsupportedDialectFeatureError(
            "mysql",
            `ALTER COLUMN ${set.type} (MySQL needs MODIFY COLUMN with the full column definition, which this action does not carry)`,
          )
      }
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
            throw new UnsupportedDialectFeatureError(
              "mssql",
              "ALTER COLUMN set_data_type without notNull (SQL Server would reset the column to nullable)",
            )
          }
          return `ALTER COLUMN ${col} ${type} ${notNull ? "NOT NULL" : "NULL"}`
        }
        case "set_default":
          return `ADD DEFAULT ${this.printExpr(set.value)} FOR ${col}`
        case "set_not_null":
        case "drop_not_null":
          if (!definition) {
            throw new UnsupportedDialectFeatureError(
              "mssql",
              `ALTER COLUMN ${set.type} (SQL Server needs the column type restated: ALTER COLUMN <type> [NOT] NULL; set \`definition\` on the alter_column action)`,
            )
          }
          const type = mapColumnType(
            "mssql",
            definition.dataType,
            definition.dialectTypes,
            shapeOf(definition),
          ).type
          validateDataType(type)
          return `ALTER COLUMN ${col} ${type} ${set.type === "set_not_null" ? "NOT NULL" : "NULL"}`
        case "drop_default":
          throw new UnsupportedDialectFeatureError(
            "mssql",
            "ALTER COLUMN drop_default must go through ALTER TABLE printing",
          )
        case "set_comment":
          throw new UnsupportedDialectFeatureError(
            "mssql",
            "ALTER COLUMN set_comment (SQL Server stores comments as extended properties; use a comment_on node)",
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
        sub.push("SET DATA TYPE", type)
        if (set.using) sub.push("USING", this.printExpr(set.using))
        break
      }
      case "set_comment":
        throw new UnsupportedDialectFeatureError(
          this.dialect,
          "ALTER COLUMN set_comment (only MySQL stores a column comment in the column definition)",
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
        throw new UnsupportedDialectFeatureError(
          this.dialect,
          "DROP TABLE ... CASCADE (drop dependent objects manually)",
        )
      }
      parts.push("CASCADE")
    }
    return parts.join(" ")
  }

  private printCreateIndex(node: CreateIndexNode): string {
    if (node.definition !== undefined && this.dialect === "pg") return node.definition
    this.guardIfNotExistsOnMssql("CREATE INDEX", node.ifNotExists)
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
        throw new UnsupportedDialectFeatureError(
          this.dialect,
          "DROP INDEX ... CASCADE (PG-only; drop dependent objects manually)",
        )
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
        throw new UnsupportedDialectFeatureError(
          "mssql",
          "CREATE OR REPLACE VIEW (SQL Server has no OR REPLACE — call .orAlter() to emit CREATE OR ALTER VIEW instead)",
        )
      }
      if (this.dialect === "sqlite") {
        throw new UnsupportedDialectFeatureError(
          "sqlite",
          "CREATE OR REPLACE VIEW (use DROP VIEW IF EXISTS + CREATE VIEW, or CREATE VIEW IF NOT EXISTS)",
        )
      }
    }
    if (node.orAlter && this.dialect !== "mssql") {
      // `OR ALTER` is SQL-Server-specific (since 2016 SP1). PG / MySQL
      // use `OR REPLACE`; SQLite has neither. Reject loudly so the
      // builder caller knows to pick the right method per dialect.
      throw new UnsupportedDialectFeatureError(
        this.dialect,
        `CREATE OR ALTER VIEW (MSSQL-only — use .orReplace() on PG/MySQL${
          this.dialect === "sqlite" ? ", or DROP VIEW IF EXISTS + CREATE VIEW on SQLite" : ""
        })`,
      )
    }
    if (node.materialized && this.dialect !== "pg") {
      // PG and Oracle support materialized views; MySQL / SQLite / MSSQL
      // do not. Refuse instead of emitting a statement the driver rejects.
      throw new UnsupportedDialectFeatureError(
        this.dialect,
        "MATERIALIZED VIEW (PG-only — use a regular view or a table cache on other dialects)",
      )
    }

    const parts: string[] = node.orAlter ? ["CREATE OR ALTER"] : ["CREATE"]
    if (node.orReplace) parts.push("OR REPLACE")
    if (node.temporary) parts.push("TEMPORARY")
    if (node.materialized) parts.push("MATERIALIZED")
    parts.push("VIEW")
    this.guardIfNotExistsOnMssql("CREATE VIEW", node.ifNotExists)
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
  private renderSelect(node: SelectNode): string {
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
        throw new UnsupportedDialectFeatureError(
          this.dialect,
          "DROP VIEW ... CASCADE (PG-only; drop dependent objects manually)",
        )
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
      throw new UnsupportedDialectFeatureError(
        "sqlite",
        "TRUNCATE TABLE (SQLite has no TRUNCATE — use `db.deleteFrom(t).allRows()`)",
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
      throw new UnsupportedDialectFeatureError(
        this.dialect,
        "TRUNCATE TABLE with multiple tables (PG only — emit one statement per table on MySQL / MSSQL)",
      )
    }

    // All PG-specific modifiers refuse on MySQL / MSSQL with a hint at
    // the right escape hatch.
    if (!isPg) {
      if (node.only) {
        throw new UnsupportedDialectFeatureError(
          this.dialect,
          "TRUNCATE ONLY (PG only — MySQL / MSSQL have no table inheritance)",
        )
      }
      if (node.restartIdentity) {
        throw new UnsupportedDialectFeatureError(
          this.dialect,
          "TRUNCATE ... RESTART IDENTITY (use DBCC CHECKIDENT on MSSQL, ALTER TABLE AUTO_INCREMENT on MySQL)",
        )
      }
      if (node.continueIdentity) {
        throw new UnsupportedDialectFeatureError(
          this.dialect,
          "TRUNCATE ... CONTINUE IDENTITY (PG only — the default behaviour is already 'continue' on MySQL / MSSQL)",
        )
      }
      if (node.cascade) {
        throw new UnsupportedDialectFeatureError(
          this.dialect,
          "TRUNCATE ... CASCADE (truncate dependent tables manually)",
        )
      }
      if (node.restrict) {
        throw new UnsupportedDialectFeatureError(
          this.dialect,
          "TRUNCATE ... RESTRICT (PG only — RESTRICT is the implicit default on MySQL / MSSQL)",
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
    throw new UnsupportedDialectFeatureError(
      "mysql",
      "standalone COMMENT ON COLUMN (MySQL requires ALTER TABLE … MODIFY COLUMN <name> <type> COMMENT '…' with the column's full type; use the inline `.comment(\"…\")` form on the column when defining the table instead)",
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

  /**
   * Emit `CREATE SEQUENCE [IF NOT EXISTS] <name>
   *   [AS <type>] [INCREMENT BY n] [MINVALUE n | NO MINVALUE]
   *   [MAXVALUE n | NO MAXVALUE] [START WITH n] [CACHE n]
   *   [CYCLE | NO CYCLE] [OWNED BY t.c | NONE]`.
   *
   * PG and MSSQL diverge on:
   *  - `IF NOT EXISTS` — PG only; MSSQL has no first-class form.
   *  - `OWNED BY` — PG only.
   *  - Negative `start` / bounds — both accept (PG requires they sit in
   *    the data-type range; we don't gate that ahead of time).
   *
   * Identifier handling: the data type and identifier slots are
   * validated through `validateDataType` / `quoteIdentifier`. The
   * numeric slots are formatted via `String(n)` after a finite-integer
   * check (a non-integer would be a Number cast to int by the engine
   * and silently round, which is worse than a clear error).
   */
  private printCreateSequence(node: CreateSequenceNode): string {
    // Refuse on MySQL / SQLite — neither has a sequence object at all.
    assertFeature(this.info, "SEQUENCES")
    if (node.ifNotExists && this.dialect === "mssql") {
      throw new UnsupportedDialectFeatureError(
        "mssql",
        "CREATE SEQUENCE IF NOT EXISTS — wrap in IF NOT EXISTS(SELECT * FROM sys.sequences WHERE name = '…') BEGIN … END",
      )
    }
    if (node.ownedBy !== undefined && this.dialect !== "pg") {
      throw new UnsupportedDialectFeatureError(
        this.dialect,
        "CREATE SEQUENCE … OWNED BY (PG-only; sequences on MSSQL aren't auto-dropped with their column)",
      )
    }

    const parts: string[] = ["CREATE SEQUENCE"]
    if (node.ifNotExists) parts.push("IF NOT EXISTS")
    parts.push(this.qualifiedName(node.name, node.schema))

    if (node.dataType !== undefined) {
      // Re-use the existing validator — `AS bigint` follows the same
      // grammar as a column data type. Refusing anything outside the
      // SAFE_DATA_TYPE_RE here blocks attacker-built ASTs from smuggling
      // extra DDL through the unquoted-type slot.
      validateDataType(node.dataType)
      parts.push("AS", node.dataType)
    }

    if (node.increment !== undefined) {
      this.assertFiniteInteger("increment", node.increment)
      parts.push("INCREMENT BY", String(node.increment))
    }

    if (node.minValue === null) {
      parts.push("NO MINVALUE")
    } else if (node.minValue !== undefined) {
      this.assertFiniteInteger("minValue", node.minValue)
      parts.push("MINVALUE", String(node.minValue))
    }

    if (node.maxValue === null) {
      parts.push("NO MAXVALUE")
    } else if (node.maxValue !== undefined) {
      this.assertFiniteInteger("maxValue", node.maxValue)
      parts.push("MAXVALUE", String(node.maxValue))
    }

    if (node.start !== undefined) {
      this.assertFiniteInteger("start", node.start)
      parts.push("START WITH", String(node.start))
    }

    if (node.cache !== undefined) {
      this.assertFiniteInteger("cache", node.cache)
      parts.push("CACHE", String(node.cache))
    }

    if (node.cycle === true) parts.push("CYCLE")
    else if (node.cycle === false) parts.push("NO CYCLE")

    if (node.ownedBy !== undefined) {
      // Guarded above — only PG reaches here.
      if (node.ownedBy === "NONE") {
        parts.push("OWNED BY NONE")
      } else {
        parts.push(
          "OWNED BY",
          `${quoteTableRef(node.ownedBy.table, this.dialect, node.ownedBy.schema)}.${quoteIdentifier(node.ownedBy.column, this.dialect)}`,
        )
      }
    }

    return parts.join(" ")
  }

  /**
   * `DROP SEQUENCE [IF EXISTS] <name> [CASCADE]`. PG accepts CASCADE;
   * MSSQL rejects it (sequences aren't part of the referential graph
   * the way tables are), so the printer refuses if set on that
   * dialect.
   */
  private printDropSequence(node: DropSequenceNode): string {
    assertFeature(this.info, "SEQUENCES")
    const parts: string[] = ["DROP SEQUENCE"]
    if (node.ifExists) parts.push("IF EXISTS")
    parts.push(this.qualifiedName(node.name, node.schema))
    if (node.cascade) {
      if (this.dialect !== "pg") {
        throw new UnsupportedDialectFeatureError(
          this.dialect,
          "DROP SEQUENCE ... CASCADE (PG-only)",
        )
      }
      parts.push("CASCADE")
    }
    return parts.join(" ")
  }

  /**
   * Emit `ALTER SEQUENCE [IF EXISTS] <name>
   *   [AS <type>] [INCREMENT BY n] [MINVALUE n | NO MINVALUE]
   *   [MAXVALUE n | NO MAXVALUE] [START WITH n] [RESTART [WITH n]]
   *   [CACHE n | NO CACHE] [CYCLE | NO CYCLE] [OWNED BY t.c | NONE]`.
   *
   * Dialect divergence handled here:
   *
   *  - `IF EXISTS` — PG only on this statement. MSSQL has no
   *    first-class form on `ALTER SEQUENCE`; refuse with the same
   *    wrapper hint we use for `CREATE SEQUENCE`.
   *  - `AS <type>` — PG only on this statement. MSSQL has no grammar
   *    for changing the data type after creation.
   *  - `START WITH <n>` — PG only on this statement. MSSQL has no
   *    `START WITH` clause on `ALTER SEQUENCE` (use the CREATE-time
   *    setting, or `RESTART WITH` for value changes).
   *  - `OWNED BY` — PG only.
   *  - `NO CACHE` — MSSQL only. PG has no `NO CACHE` keyword on
   *    ALTER; pass `CACHE 1` (the implicit minimum) instead.
   *
   * If no option is set, the statement is meaningless — `ALTER
   * SEQUENCE <name>` with no clauses is a parse error on both PG and
   * MSSQL. Refuse early so the caller sees a clear builder-side error
   * rather than a cryptic database error.
   */
  private printAlterSequence(node: AlterSequenceNode): string {
    assertFeature(this.info, "SEQUENCES")

    // MSSQL-only refusals on ALTER SEQUENCE clauses.
    if (this.dialect === "mssql") {
      if (node.ifExists) {
        throw new UnsupportedDialectFeatureError(
          "mssql",
          "ALTER SEQUENCE IF EXISTS — wrap in IF EXISTS(SELECT * FROM sys.sequences WHERE name = '…') BEGIN … END",
        )
      }
      if (node.dataType !== undefined) {
        throw new UnsupportedDialectFeatureError(
          "mssql",
          "ALTER SEQUENCE … AS <type> (PG only; MSSQL has no grammar for changing the data type after creation — drop and recreate the sequence)",
        )
      }
      if (node.start !== undefined) {
        throw new UnsupportedDialectFeatureError(
          "mssql",
          "ALTER SEQUENCE … START WITH (PG only; MSSQL has no START WITH clause on ALTER — use .restartWith(n) to reset the current value, or set START WITH at CREATE time)",
        )
      }
      if (node.ownedBy !== undefined) {
        throw new UnsupportedDialectFeatureError(
          "mssql",
          "ALTER SEQUENCE … OWNED BY (PG only; sequences on MSSQL aren't auto-dropped with their column)",
        )
      }
    } else if (node.cache === null) {
      // `NO CACHE` is MSSQL-only on this statement — PG has no
      // equivalent keyword on ALTER. Refuse rather than silently emit
      // SQL that fails at parse time.
      throw new UnsupportedDialectFeatureError(
        this.dialect,
        "ALTER SEQUENCE … NO CACHE (MSSQL only; PG has no NO CACHE keyword on ALTER — use .cache(1) instead)",
      )
    }

    // Reject the all-defaults form early — both engines reject an
    // empty option list at parse, and a clearer error helps the caller
    // notice a no-op builder chain.
    if (!this.hasAnyAlterSequenceOption(node)) {
      throw new InvalidDdlError(
        "ALTER SEQUENCE requires at least one option — set increment / restart / cache / cycle / etc. before compiling.",
      )
    }

    const parts: string[] = ["ALTER SEQUENCE"]
    if (node.ifExists) parts.push("IF EXISTS")
    parts.push(this.qualifiedName(node.name, node.schema))

    if (node.dataType !== undefined) {
      validateDataType(node.dataType)
      parts.push("AS", node.dataType)
    }

    if (node.increment !== undefined) {
      this.assertFiniteInteger("increment", node.increment)
      parts.push("INCREMENT BY", String(node.increment))
    }

    if (node.minValue === null) {
      parts.push("NO MINVALUE")
    } else if (node.minValue !== undefined) {
      this.assertFiniteInteger("minValue", node.minValue)
      parts.push("MINVALUE", String(node.minValue))
    }

    if (node.maxValue === null) {
      parts.push("NO MAXVALUE")
    } else if (node.maxValue !== undefined) {
      this.assertFiniteInteger("maxValue", node.maxValue)
      parts.push("MAXVALUE", String(node.maxValue))
    }

    if (node.start !== undefined) {
      this.assertFiniteInteger("start", node.start)
      parts.push("START WITH", String(node.start))
    }

    if (node.restart !== undefined) {
      if (node.restart === true) {
        parts.push("RESTART")
      } else {
        this.assertFiniteInteger("restart", node.restart.value)
        parts.push("RESTART WITH", String(node.restart.value))
      }
    }

    if (node.cache === null) {
      // Guarded above on non-MSSQL — only MSSQL reaches here.
      parts.push("NO CACHE")
    } else if (node.cache !== undefined) {
      this.assertFiniteInteger("cache", node.cache)
      parts.push("CACHE", String(node.cache))
    }

    if (node.cycle === true) parts.push("CYCLE")
    else if (node.cycle === false) parts.push("NO CYCLE")

    if (node.ownedBy !== undefined) {
      // Guarded above — only PG reaches here.
      if (node.ownedBy === "NONE") {
        parts.push("OWNED BY NONE")
      } else {
        parts.push(
          "OWNED BY",
          `${quoteTableRef(node.ownedBy.table, this.dialect, node.ownedBy.schema)}.${quoteIdentifier(node.ownedBy.column, this.dialect)}`,
        )
      }
    }

    return parts.join(" ")
  }

  /**
   * Does the {@link AlterSequenceNode} carry at least one effective
   * option? Used to refuse the bare `ALTER SEQUENCE <name>` form,
   * which both engines reject at parse.
   */
  private hasAnyAlterSequenceOption(node: AlterSequenceNode): boolean {
    return (
      node.dataType !== undefined ||
      node.increment !== undefined ||
      node.minValue !== undefined ||
      node.maxValue !== undefined ||
      node.start !== undefined ||
      node.restart !== undefined ||
      node.cache !== undefined ||
      node.cycle !== undefined ||
      node.ownedBy !== undefined
    )
  }

  /** Shared schema-qualified name helper for sequence DDL. */
  private qualifiedName(name: string, schema?: string): string {
    return schema
      ? `${quoteIdentifier(schema, this.dialect)}.${quoteIdentifier(name, this.dialect)}`
      : quoteIdentifier(name, this.dialect)
  }

  /**
   * Reject non-finite / non-integer numeric values in sequence DDL.
   * The numbers go into the SQL text verbatim (no parameter binding —
   * DDL doesn't bind), so silently rounding a `1.5` to `1` would
   * mask a builder-side bug; failing fast points the caller at the
   * offending call site.
   */
  private assertFiniteInteger(field: string, value: number): void {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new InvalidDdlError(
        `SEQUENCE: ${field} must be a finite integer, got ${String(value)}.`,
      )
    }
  }

  /**
   * Emit `VACUUM [ ( option, option, ... ) ] [ table [, table ...] ]`.
   *
   * PG-only; the printer refuses on MySQL / SQLite / MSSQL via the
   * `VACUUM_STMT` feature gate.
   *
   * Option ordering follows the PG documentation tour for stable
   * serialisation. Each option emits its keyword unconditionally when
   * set true; `truncate` is the only flag where the false form is
   * meaningful (`TRUNCATE FALSE` skips PG's default trailing-page
   * truncate), so the printer emits the explicit value when the slot
   * is set.
   */
  private printVacuum(node: VacuumNode): string {
    assertFeature(this.info, "VACUUM_STMT")
    const options: string[] = []
    if (node.full) options.push("FULL")
    if (node.freeze) options.push("FREEZE")
    if (node.verbose) options.push("VERBOSE")
    if (node.analyze) options.push("ANALYZE")
    if (node.skipLocked) options.push("SKIP_LOCKED")
    // `truncate` field controls both directions. PG's default is
    // `TRUNCATE TRUE`; we only emit when the slot is set.
    if (node.truncate !== undefined) {
      options.push(node.truncate ? "TRUNCATE" : "TRUNCATE FALSE")
    }
    const parts: string[] = ["VACUUM"]
    if (options.length > 0) parts.push(`(${options.join(", ")})`)
    if (node.tables && node.tables.length > 0) {
      parts.push(node.tables.map((t) => quoteIdentifier(t, this.dialect)).join(", "))
    }
    return parts.join(" ")
  }

  /**
   * Emit `ANALYZE [ ( option, option, ... ) ] [ table [, table ...] ]`.
   *
   * PG-only under this exact grammar; the printer refuses on MySQL /
   * SQLite / MSSQL.
   */
  private printAnalyze(node: AnalyzeNode): string {
    assertFeature(this.info, "ANALYZE_STMT")
    const options: string[] = []
    if (node.verbose) options.push("VERBOSE")
    if (node.skipLocked) options.push("SKIP_LOCKED")
    const parts: string[] = ["ANALYZE"]
    if (options.length > 0) parts.push(`(${options.join(", ")})`)
    if (node.tables && node.tables.length > 0) {
      parts.push(node.tables.map((t) => quoteIdentifier(t, this.dialect)).join(", "))
    }
    return parts.join(" ")
  }

  /**
   * Emit `REINDEX [ ( VERBOSE ) ] { INDEX | TABLE | SCHEMA | DATABASE
   * | SYSTEM } [CONCURRENTLY] <name>`.
   *
   * PG-only. The grammar puts the option list (just `VERBOSE` in the
   * supported first cut) *before* the target keyword and the
   * `CONCURRENTLY` flag goes *after* the target keyword but *before*
   * the name.
   *
   * `target` is type-restricted to the five PG keywords; the printer
   * still routes through a final switch to surface a clearer error if
   * an attacker-crafted AST passes anything else through. `name` is
   * quoted via `quoteIdentifier` so reserved words, mixed case, and
   * Unicode all survive verbatim.
   */
  private printReindex(node: ReindexNode): string {
    assertFeature(this.info, "REINDEX_STMT")
    // Defensive — the AST type narrows this, but a hand-built node
    // could smuggle in anything via `as unknown`. Surface a clear
    // error rather than emit a string PG will silently misinterpret.
    switch (node.target) {
      case "INDEX":
      case "TABLE":
      case "SCHEMA":
      case "DATABASE":
      case "SYSTEM":
        break
      default:
        throw new InvalidDdlError(
          `REINDEX: target must be one of INDEX / TABLE / SCHEMA / DATABASE / SYSTEM — got "${String(
            (node as { target: string }).target,
          )}".`,
        )
    }
    const parts: string[] = ["REINDEX"]
    if (node.verbose) parts.push("(VERBOSE)")
    parts.push(node.target)
    if (node.concurrently) parts.push("CONCURRENTLY")
    parts.push(quoteIdentifier(node.name, this.dialect))
    return parts.join(" ")
  }

  /**
   * Emit `LOCK TABLE [ONLY] <name> [, ...] [IN <mode> MODE] [NOWAIT]`.
   *
   * PG-only — refuses on MySQL / SQLite / MSSQL via the
   * `LOCK_TABLE_STMT` feature gate (MySQL's `LOCK TABLES` is a
   * different statement entirely; MSSQL uses table hints; SQLite has
   * no equivalent).
   *
   * Defensive guards beyond the type system:
   *
   *  - `tables` must be non-empty. The builder constructor seeds at
   *    least one name, but a hand-rolled AST could land here.
   *  - `mode` is type-restricted to the eight PG keywords; the switch
   *    surface guards against `as unknown` smuggling other tokens
   *    into the unquoted SQL slot.
   *
   * The emitted shape always uses the `LOCK TABLE` long form rather
   * than the `LOCK` short form — both are valid PG, but `LOCK TABLE`
   * reads cleaner in audit trails and matches what `pg_dump` emits.
   */
  private printLockTable(node: LockTableNode): string {
    assertFeature(this.info, "LOCK_TABLE_STMT")
    if (node.tables.length === 0) {
      throw new InvalidDdlError("LOCK TABLE requires at least one table name.")
    }
    if (node.mode !== undefined) {
      switch (node.mode) {
        case "ACCESS SHARE":
        case "ROW SHARE":
        case "ROW EXCLUSIVE":
        case "SHARE UPDATE EXCLUSIVE":
        case "SHARE":
        case "SHARE ROW EXCLUSIVE":
        case "EXCLUSIVE":
        case "ACCESS EXCLUSIVE":
          break
        default:
          throw new InvalidDdlError(
            `LOCK TABLE: mode must be one of ACCESS SHARE / ROW SHARE / ROW EXCLUSIVE / SHARE UPDATE EXCLUSIVE / SHARE / SHARE ROW EXCLUSIVE / EXCLUSIVE / ACCESS EXCLUSIVE — got "${String(
              (node as { mode: string }).mode,
            )}".`,
          )
      }
    }
    const parts: string[] = ["LOCK TABLE"]
    if (node.only) parts.push("ONLY")
    parts.push(node.tables.map((t) => quoteIdentifier(t, this.dialect)).join(", "))
    if (node.mode !== undefined) {
      parts.push("IN", node.mode, "MODE")
    }
    if (node.noWait) parts.push("NOWAIT")
    return parts.join(" ")
  }

  /**
   * Emit `COPY table [(cols)] FROM STDIN [WITH (...)]` or
   * `COPY { table [(cols)] | (query) } TO STDOUT [WITH (...)]`. PG only —
   * the printer refuses on every non-PG dialect via `COPY_STMT` and
   * surfaces a dialect-native pointer (`LOAD DATA INFILE`, `BULK
   * INSERT`, `.import` / `.export`).
   *
   * Validation:
   *
   *  - `direction === "from"` requires a table and `source === "STDIN"`.
   *    The query form is rejected (PG itself doesn't allow it).
   *  - `direction === "to"` accepts exactly one of `table` / `query`
   *    (mutually exclusive) and requires `source === "STDOUT"`.
   *  - Option strings flow through `quoteStringLiteral` to keep the
   *    `'…'` literal slot tight against injection.
   *
   * Options are emitted in a stable order — `FORMAT, FREEZE, DELIMITER,
   * NULL, HEADER, QUOTE, ESCAPE, ENCODING` — so two builds with the
   * same inputs serialise identically (handy for test snapshots and
   * audit-trail diffs).
   */
  private printCopy(node: CopyNode): string {
    if (this.dialect !== "pg") {
      // Dialect-specific hint at the equivalent surface. The feature
      // gate would phrase this as "COPY is not supported in mysql"
      // which is technically accurate but unhelpful — the engine has
      // an answer to the same question, just under a different name.
      const hint =
        this.dialect === "mysql"
          ? "use LOAD DATA [LOCAL] INFILE for bulk import / SELECT … INTO OUTFILE for bulk export"
          : this.dialect === "sqlite"
            ? "use the sqlite3 CLI's .import / .export commands (not SQL)"
            : "use BULK INSERT for bulk import / bcp for bulk export"
      throw new UnsupportedDialectFeatureError(this.dialect, `COPY (${hint})`)
    }

    if (node.direction !== "from" && node.direction !== "to") {
      throw new InvalidDdlError(
        `COPY: direction must be "from" or "to" — got "${String(
          (node as { direction: string }).direction,
        )}".`,
      )
    }

    // Direction-specific source/destination guards. STDIN/STDOUT are
    // the only legal values; anything else (a hand-rolled AST with a
    // file path or PROGRAM token) bails up front.
    if (node.direction === "from") {
      if (node.source !== "STDIN") {
        throw new InvalidDdlError(
          `COPY FROM: source must be "STDIN" (file paths and PROGRAM are deferred) — got "${String(
            (node as { source: string }).source,
          )}".`,
        )
      }
      if (node.query) {
        throw new InvalidDdlError("COPY FROM does not accept a query — pass a table instead.")
      }
      if (!node.table) {
        throw new InvalidDdlError(
          "COPY FROM requires a table — call copyFrom(table) at the call site.",
        )
      }
    } else {
      if (node.source !== "STDOUT") {
        throw new InvalidDdlError(
          `COPY TO: source must be "STDOUT" (file paths and PROGRAM are deferred) — got "${String(
            (node as { source: string }).source,
          )}".`,
        )
      }
      if (node.table && node.query) {
        throw new InvalidDdlError("COPY TO: table and query are mutually exclusive — set only one.")
      }
      if (!node.table && !node.query) {
        throw new InvalidDdlError(
          "COPY TO requires either a table or a query — call copyTo(table) or .query(select) at the call site.",
        )
      }
      if (node.query && node.table?.columns && node.table.columns.length > 0) {
        // Defensive — `.query()` clears the table side, but a
        // hand-built AST could still set both. PG would reject the
        // statement; surface a clearer message here.
        throw new InvalidDdlError(
          "COPY TO: column list is only valid with the table form, not the query form.",
        )
      }
    }

    const parts: string[] = ["COPY"]

    if (node.direction === "from" || (node.direction === "to" && node.table)) {
      const t = node.table!
      const namePart = quoteIdentifier(t.name, this.dialect)
      if (t.columns && t.columns.length > 0) {
        const cols = t.columns.map((c) => quoteIdentifier(c, this.dialect)).join(", ")
        parts.push(`${namePart} (${cols})`)
      } else {
        parts.push(namePart)
      }
    } else {
      // Query form (only valid for COPY TO). Routes through the
      // configured SELECT printer so plugins/hooks/normalize/optimize
      // all apply to the inner query — same model as CREATE VIEW AS
      // SELECT.
      parts.push(`(${this.renderSelect(node.query!)})`)
    }

    parts.push(node.direction === "from" ? "FROM" : "TO")
    parts.push(node.source)

    if (node.options) {
      const optsSql = this.formatCopyOptions(node)
      if (optsSql.length > 0) {
        parts.push(`WITH (${optsSql.join(", ")})`)
      }
    }

    return parts.join(" ")
  }

  /**
   * Render the `WITH ( option [, ...] )` payload for a {@link CopyNode}.
   * Returns the option fragments only (no parens, no `WITH`) so the
   * caller can decide whether to emit the wrapper. Direction-aware:
   * `FREEZE` is `COPY FROM`-only, `HEADER MATCH` is `COPY FROM`-only.
   */
  private formatCopyOptions(node: CopyNode): string[] {
    const o = node.options!
    const out: string[] = []

    if (o.format !== undefined) {
      switch (o.format) {
        case "TEXT":
        case "CSV":
        case "BINARY":
          // PG accepts the format token bare without quoting; lowercase
          // matches the form PG itself prints in `\copy --help` output
          // and what every COPY example in the docs uses.
          out.push(`FORMAT ${o.format.toLowerCase()}`)
          break
        default:
          throw new InvalidDdlError(
            `COPY: format must be one of TEXT / CSV / BINARY — got "${String(
              (o as { format: string }).format,
            )}".`,
          )
      }
    }

    if (o.freeze) {
      if (node.direction !== "from") {
        throw new InvalidDdlError("COPY: FREEZE is only valid on COPY FROM.")
      }
      out.push("FREEZE")
    }

    if (o.delimiter !== undefined) {
      out.push(`DELIMITER ${quoteStringLiteral(o.delimiter, this.dialect)}`)
    }

    if (o.nullString !== undefined) {
      out.push(`NULL ${quoteStringLiteral(o.nullString, this.dialect)}`)
    }

    if (o.header !== undefined) {
      if (o.header === "MATCH") {
        if (node.direction !== "from") {
          throw new InvalidDdlError("COPY: HEADER MATCH is only valid on COPY FROM.")
        }
        out.push("HEADER MATCH")
      } else if (typeof o.header === "boolean") {
        out.push(`HEADER ${o.header ? "true" : "false"}`)
      } else {
        throw new InvalidDdlError(
          `COPY: header must be a boolean or "MATCH" — got "${String(o.header)}".`,
        )
      }
    }

    if (o.quote !== undefined) {
      out.push(`QUOTE ${quoteStringLiteral(o.quote, this.dialect)}`)
    }

    if (o.escape !== undefined) {
      out.push(`ESCAPE ${quoteStringLiteral(o.escape, this.dialect)}`)
    }

    if (o.encoding !== undefined) {
      out.push(`ENCODING ${quoteStringLiteral(o.encoding, this.dialect)}`)
    }

    return out
  }

  /**
   * Emit `LISTEN <channel>`. PG only; refuses on every other dialect
   * via the `PUBSUB` feature gate. Channel name flows through
   * `validateFunctionName` first (rejecting anything that isn't a plain
   * SQL identifier) and is then quoted via `quoteIdentifier` so mixed
   * case and reserved keywords survive.
   */
  private printListen(node: ListenNode): string {
    assertFeature(this.info, "PUBSUB")
    validateFunctionName(node.channel)
    return `LISTEN ${quoteIdentifier(node.channel, this.dialect)}`
  }

  /**
   * Emit `UNLISTEN <channel>` or `UNLISTEN *`. PG only.
   *
   * The wildcard form (`"*"`) drops every current subscription on the
   * session in one statement; everything else is treated as a named
   * channel, gated by `validateFunctionName`, and quoted via
   * `quoteIdentifier`.
   */
  private printUnlisten(node: UnlistenNode): string {
    assertFeature(this.info, "PUBSUB")
    if (node.channel === "*") return "UNLISTEN *"
    validateFunctionName(node.channel)
    return `UNLISTEN ${quoteIdentifier(node.channel, this.dialect)}`
  }

  /**
   * Emit `NOTIFY <channel> [, '<payload>']`. PG only.
   *
   * Channel name flows through `validateFunctionName` then
   * `quoteIdentifier`; the optional payload is escaped through
   * `quoteStringLiteral`, like every other string-literal slot in the printer.
   */
  private printNotify(node: NotifyNode): string {
    assertFeature(this.info, "PUBSUB")
    validateFunctionName(node.channel)
    const head = `NOTIFY ${quoteIdentifier(node.channel, this.dialect)}`
    if (node.payload === undefined) return head
    return `${head}, ${quoteStringLiteral(node.payload, this.dialect)}`
  }

  /**
   * Emit `CREATE POLICY <name> ON <table>
   *   [AS PERMISSIVE | RESTRICTIVE]
   *   [FOR { ALL | SELECT | INSERT | UPDATE | DELETE }]
   *   [TO role [, ...]]
   *   [USING (<expr>)]
   *   [WITH CHECK (<expr>)]`.
   *
   * PG only — refuses on every non-PG dialect via the
   * `ROW_LEVEL_SECURITY` feature gate.
   *
   * Mutually-exclusive flags:
   *
   *  - `permissive` + `restrictive` — set only one; PG accepts at most
   *    one `AS …` token. We refuse early when both are true.
   *
   * `forCommand` is type-restricted to the five PG keywords; the
   * `default` arm guards against hand-crafted ASTs that try to smuggle
   * other tokens through. Roles list passes through `quoteIdentifier`
   * except for the three reserved tokens `PUBLIC` / `CURRENT_USER` /
   * `SESSION_USER`, which PG accepts as bare keywords.
   */
  private printCreatePolicy(node: CreatePolicyNode): string {
    assertFeature(this.info, "ROW_LEVEL_SECURITY")
    if (node.permissive && node.restrictive) {
      throw new InvalidDdlError(
        "CREATE POLICY: permissive and restrictive are mutually exclusive — set only one.",
      )
    }
    if (!node.table) {
      throw new InvalidDdlError(
        `CREATE POLICY "${node.name}" requires a target table — call .on(table) before compiling.`,
      )
    }

    const parts: string[] = [
      "CREATE POLICY",
      quoteIdentifier(node.name, this.dialect),
      "ON",
      this.qualifiedName(node.table, node.schema),
    ]

    if (node.restrictive) parts.push("AS RESTRICTIVE")
    else if (node.permissive) parts.push("AS PERMISSIVE")

    if (node.forCommand !== undefined) {
      switch (node.forCommand) {
        case "ALL":
        case "SELECT":
        case "INSERT":
        case "UPDATE":
        case "DELETE":
          parts.push("FOR", node.forCommand)
          break
        default:
          throw new InvalidDdlError(
            `CREATE POLICY: forCommand must be one of ALL / SELECT / INSERT / UPDATE / DELETE — got "${String(
              (node as { forCommand: string }).forCommand,
            )}".`,
          )
      }
    }

    if (node.roles && node.roles.length > 0) {
      const rendered = node.roles.map((r) => this.renderPolicyRole(r))
      parts.push("TO", rendered.join(", "))
    }

    if (node.using !== undefined) {
      parts.push("USING", `(${this.printExpr(node.using)})`)
    }

    if (node.withCheck !== undefined) {
      parts.push("WITH CHECK", `(${this.printExpr(node.withCheck)})`)
    }

    return parts.join(" ")
  }

  /**
   * Emit `DROP POLICY [IF EXISTS] <name> ON <table> [CASCADE]`. PG
   * only.
   */
  private printDropPolicy(node: DropPolicyNode): string {
    assertFeature(this.info, "ROW_LEVEL_SECURITY")
    if (!node.table) {
      throw new InvalidDdlError(
        `DROP POLICY "${node.name}" requires a target table — call .on(table) before compiling.`,
      )
    }

    const parts: string[] = ["DROP POLICY"]
    if (node.ifExists) parts.push("IF EXISTS")
    parts.push(quoteIdentifier(node.name, this.dialect))
    parts.push("ON", this.qualifiedName(node.table, node.schema))
    if (node.cascade) parts.push("CASCADE")
    return parts.join(" ")
  }

  /**
   * Emit `ALTER POLICY <name> ON <table>` in either of its two forms:
   *
   *  - Rename: `ALTER POLICY <name> ON <table> RENAME TO <new>`.
   *  - Modify: `ALTER POLICY <name> ON <table>
   *    [TO role[, ...]] [USING (<expr>)] [WITH CHECK (<expr>)]`.
   *
   * The two forms are mutually exclusive — PG itself refuses any
   * modify-clause alongside `RENAME TO`. The printer refuses at print
   * time so a hand-rolled AST can't slip past the builder. PG also
   * requires at least one alterable clause; the printer surfaces a
   * clearer error than PG's "syntax error" when none is set.
   */
  private printAlterPolicy(node: AlterPolicyNode): string {
    assertFeature(this.info, "ROW_LEVEL_SECURITY")
    if (!node.table) {
      throw new InvalidDdlError(
        `ALTER POLICY "${node.name}" requires a target table — call .on(table) before compiling.`,
      )
    }
    const hasRename = node.renameTo !== undefined
    const hasRoles = node.roles !== undefined
    const hasUsing = node.using !== undefined
    const hasWithCheck = node.withCheck !== undefined
    const hasModify = hasRoles || hasUsing || hasWithCheck
    if (hasRename && hasModify) {
      throw new InvalidDdlError(
        `ALTER POLICY "${node.name}": RENAME TO and the modify-form clauses ` +
          `(TO / USING / WITH CHECK) are mutually exclusive — set only one form per statement.`,
      )
    }
    if (!hasRename && !hasModify) {
      throw new InvalidDdlError(
        `ALTER POLICY "${node.name}" requires at least one clause — ` +
          `set .renameTo(...), .to(...), .using(...), or .withCheck(...).`,
      )
    }

    const parts: string[] = [
      "ALTER POLICY",
      quoteIdentifier(node.name, this.dialect),
      "ON",
      this.qualifiedName(node.table, node.schema),
    ]

    if (hasRename) {
      parts.push("RENAME TO", quoteIdentifier(node.renameTo!, this.dialect))
      return parts.join(" ")
    }

    if (hasRoles) {
      // Empty array is a builder-side mistake — PG would emit `TO`
      // without role names and reject the statement.
      if (node.roles!.length === 0) {
        throw new InvalidDdlError(
          `ALTER POLICY "${node.name}": .to(...) requires at least one role name — ` +
            `pass undefined (skip the call) to leave roles unchanged.`,
        )
      }
      const rendered = node.roles!.map((r) => this.renderPolicyRole(r))
      parts.push("TO", rendered.join(", "))
    }

    if (hasUsing) {
      parts.push("USING", `(${this.printExpr(node.using!)})`)
    }

    if (hasWithCheck) {
      parts.push("WITH CHECK", `(${this.printExpr(node.withCheck!)})`)
    }

    return parts.join(" ")
  }

  /**
   * Render a single entry in a CREATE POLICY `TO` list. The three
   * reserved keywords `PUBLIC` / `CURRENT_USER` / `SESSION_USER` pass
   * through verbatim (uppercased for stable output); anything else is
   * treated as a role identifier and quoted accordingly.
   */
  private renderPolicyRole(role: string): string {
    const upper = role.toUpperCase()
    if (upper === "PUBLIC" || upper === "CURRENT_USER" || upper === "SESSION_USER") {
      return upper
    }
    return quoteIdentifier(role, this.dialect)
  }

  /**
   * Emit `CREATE [OR REPLACE] FUNCTION "name"(args) RETURNS type
   * LANGUAGE sql|plpgsql [IMMUTABLE|STABLE] [STRICT] [PARALLEL …]
   * [SECURITY …] AS $$ ... $$`. PostgreSQL only (Phase 1, ADR 005).
   *
   * Body emission:
   *  - `language === "sql"` → `AS $$ SELECT <expr> $$`
   *  - `language === "plpgsql"` → `AS $$ BEGIN RETURN <expr>; END $$`
   *
   * The body's expression flows through this printer's `printExpr` —
   * column refs get identifier-quoted, literal `val(...)` lowers
   * inline, nested typed-function calls round-trip as quoted bare
   * function calls.
   */
  private printCreateFunction(node: CreateFunctionNode): string {
    assertFeature(this.info, "CREATE_FUNCTION")
    validateFunctionName(node.name)
    validateDataType(node.returns)
    if (node.immutable && node.stable) {
      throw new InvalidDdlError(
        `CREATE FUNCTION "${node.name}": IMMUTABLE and STABLE are mutually exclusive — set only one volatility.`,
      )
    }

    const head: string[] = ["CREATE"]
    if (node.orReplace) head.push("OR REPLACE")
    head.push("FUNCTION")
    head.push(this.qualifiedName(node.name, node.schema))

    const argList = node.args.map((a) => this.renderFunctionArg(node.name, a)).join(", ")
    const parts: string[] = [`${head.join(" ")}(${argList})`]

    parts.push("RETURNS", node.returns)

    if (node.language !== "sql" && node.language !== "plpgsql") {
      throw new InvalidDdlError(
        `CREATE FUNCTION "${node.name}": language must be "sql" or "plpgsql", got ${JSON.stringify(node.language)}.`,
      )
    }
    parts.push("LANGUAGE", node.language)

    if (node.immutable) parts.push("IMMUTABLE")
    else if (node.stable) parts.push("STABLE")

    if (node.strict) parts.push("STRICT")

    if (node.parallel !== undefined) {
      if (
        node.parallel !== "safe" &&
        node.parallel !== "restricted" &&
        node.parallel !== "unsafe"
      ) {
        throw new InvalidDdlError(
          `CREATE FUNCTION "${node.name}": parallel must be "safe" / "restricted" / "unsafe".`,
        )
      }
      parts.push("PARALLEL", node.parallel)
    }

    if (node.security !== undefined) {
      if (node.security !== "definer" && node.security !== "invoker") {
        throw new InvalidDdlError(
          `CREATE FUNCTION "${node.name}": security must be "definer" or "invoker".`,
        )
      }
      parts.push("SECURITY", node.security === "definer" ? "DEFINER" : "INVOKER")
    }

    parts.push(`AS ${dollarQuote(this.functionBody(node))}`)
    return parts.join(" ")
  }

  private functionBody(node: CreateFunctionNode): string {
    if (node.body.type === "raw_function_body") return node.body.text
    if (isStatementBlock(node.body)) {
      if (node.language !== "plpgsql") {
        throw new InvalidDdlError(
          `CREATE FUNCTION "${node.name}": a statement body needs LANGUAGE plpgsql — ` +
            "call .languagePlpgsql(), or give an expression body for LANGUAGE sql.",
        )
      }
      return ` ${this.printBlock(node.body)} `
    }
    const body = this.printExpr(node.body)
    return node.language === "sql" ? ` SELECT ${body} ` : ` BEGIN RETURN ${body}; END `
  }

  /** `[<<label>>] [DECLARE …] BEGIN … END` — the plpgsql body. */
  private printBlock(block: StatementBlockNode): string {
    const parts: string[] = []
    if (block.label !== undefined) {
      validateFunctionName(block.label)
      parts.push(`<<${block.label}>>`)
    }
    if (block.declarations !== undefined && block.declarations.length > 0) {
      parts.push("DECLARE")
      for (const d of block.declarations) {
        validateFunctionName(d.name)
        validateDataType(d.dataType)
        const decl: string[] = [quoteIdentifier(d.name, this.dialect)]
        if (d.constant) decl.push("CONSTANT")
        decl.push(d.dataType)
        if (d.notNull) decl.push("NOT NULL")
        if (d.initial !== undefined) decl.push(":=", this.printExpr(d.initial))
        parts.push(`${decl.join(" ")};`)
      }
    }
    parts.push("BEGIN")
    parts.push(this.printStatements(block.statements))
    parts.push("END")
    return parts.join(" ")
  }

  private printStatements(statements: PlpgsqlStatement[]): string {
    return statements.map((s) => this.printStatement(s)).join(" ")
  }

  /**
   * Every statement ends in its own semicolon. plpgsql needs one after `END IF`
   * and `END LOOP` too, which is the detail that makes a hand-built string body
   * fail to compile.
   */
  private printStatement(statement: PlpgsqlStatement): string {
    switch (statement.type) {
      case "plpgsql_return":
        return statement.value === undefined
          ? "RETURN;"
          : `RETURN ${this.printExpr(statement.value)};`
      case "plpgsql_return_next":
        return `RETURN NEXT ${this.printExpr(statement.value)};`
      case "plpgsql_return_query":
        return `RETURN QUERY ${this.printEmbedded(statement.query)};`
      case "plpgsql_assign":
        validateFunctionName(statement.target)
        return `${quoteIdentifier(statement.target, this.dialect)} := ${this.printExpr(statement.value)};`
      case "plpgsql_if": {
        const parts: string[] = []
        statement.branches.forEach((branch, i) => {
          parts.push(i === 0 ? "IF" : "ELSIF")
          parts.push(this.printExpr(branch.condition), "THEN")
          parts.push(this.printStatements(branch.body))
        })
        if (statement.otherwise !== undefined) {
          parts.push("ELSE", this.printStatements(statement.otherwise))
        }
        parts.push("END IF;")
        return parts.join(" ")
      }
      case "plpgsql_while":
        return `${this.label(statement.label)}WHILE ${this.printExpr(statement.condition)} LOOP ${this.printStatements(statement.body)} END LOOP;`
      case "plpgsql_for_range": {
        const bounds = [this.printExpr(statement.from), "..", this.printExpr(statement.to)].join(
          " ",
        )
        const by = statement.by === undefined ? "" : ` BY ${this.printExpr(statement.by)}`
        validateFunctionName(statement.variable)
        return `${this.label(statement.label)}FOR ${quoteIdentifier(statement.variable, this.dialect)} IN ${statement.reverse ? "REVERSE " : ""}${bounds}${by} LOOP ${this.printStatements(statement.body)} END LOOP;`
      }
      case "plpgsql_for_query":
        validateFunctionName(statement.variable)
        return `${this.label(statement.label)}FOR ${quoteIdentifier(statement.variable, this.dialect)} IN ${this.printEmbedded(statement.query)} LOOP ${this.printStatements(statement.body)} END LOOP;`
      case "plpgsql_loop":
        return `${this.label(statement.label)}LOOP ${this.printStatements(statement.body)} END LOOP;`
      case "plpgsql_exit":
        return `EXIT${this.labelRef(statement.label)}${this.when(statement.when)};`
      case "plpgsql_continue":
        return `CONTINUE${this.labelRef(statement.label)}${this.when(statement.when)};`
      case "plpgsql_raise": {
        const level = statement.level.toUpperCase()
        const parts = [`RAISE ${level} ${quoteStringLiteral(statement.message, this.dialect)}`]
        if (statement.using !== undefined && statement.using.length > 0) {
          const using = statement.using
            .map((u) => `${u.option} = ${this.printExpr(u.value)}`)
            .join(", ")
          parts.push(`USING ${using}`)
        }
        return `${parts.join(" ")};`
      }
      case "plpgsql_perform":
        return `PERFORM ${this.printEmbedded(statement.query)};`
      case "plpgsql_statement":
        return `${this.printEmbedded(statement.query)};`
      case "plpgsql_block":
        return `${this.printBlock(statement.block)};`
      case "plpgsql_null":
        return "NULL;"
    }
  }

  /**
   * Render a statement embedded in a plpgsql body.
   *
   * A parameter is refused rather than emitted: inside `$$ … $$` a `$1` names
   * the function's own argument, so a placeholder from the query builder would
   * silently bind to the wrong thing. Reference the argument or a declared
   * variable by name instead.
   */
  private printEmbedded(node: ASTNode): string {
    if (!this.selectPrinter) {
      throw new InternalError(
        "DDLPrinter has no SELECT printer for a statement inside a function body",
      )
    }
    const rendered = withTextCounts(() => this.selectPrinter!(node as SelectNode))
    if (rendered.params.length > 0) {
      throw new InvalidDdlError(
        "A statement inside a plpgsql body cannot carry parameters — inside $$ … $$ a " +
          "placeholder names the function's own argument. Reference the argument or a " +
          "declared variable by name.",
      )
    }
    return rendered.sql
  }

  private label(name: string | undefined): string {
    if (name === undefined) return ""
    validateFunctionName(name)
    return `<<${name}>> `
  }

  private labelRef(name: string | undefined): string {
    if (name === undefined) return ""
    validateFunctionName(name)
    return ` ${quoteIdentifier(name, this.dialect)}`
  }

  private when(condition: ExpressionNode | undefined): string {
    return condition === undefined ? "" : ` WHEN ${this.printExpr(condition)}`
  }

  /** Render one entry in the `CREATE FUNCTION` parameter list. */
  private renderFunctionArg(fnName: string, arg: FunctionArg): string {
    if (!arg.name) {
      throw new InvalidDdlError(
        `CREATE FUNCTION "${fnName}": every argument needs a name (got an empty string).`,
      )
    }
    validateFunctionName(arg.name)
    validateDataType(arg.type)
    const parts: string[] = []
    if (arg.mode !== undefined && arg.mode !== "IN") {
      if (arg.mode !== "OUT" && arg.mode !== "INOUT" && arg.mode !== "VARIADIC") {
        throw new InvalidDdlError(
          `CREATE FUNCTION "${fnName}": argument mode must be IN / OUT / INOUT / VARIADIC, got ${JSON.stringify(arg.mode)}.`,
        )
      }
      parts.push(arg.mode)
    }
    parts.push(quoteIdentifier(arg.name, this.dialect))
    parts.push(arg.type)
    if (arg.defaultValue !== undefined) {
      parts.push("DEFAULT", this.printExpr(arg.defaultValue))
    }
    return parts.join(" ")
  }

  private printDropFunction(node: DropFunctionNode): string {
    assertFeature(this.info, "CREATE_FUNCTION")
    validateFunctionName(node.name)
    const parts: string[] = ["DROP FUNCTION"]
    if (node.ifExists) parts.push("IF EXISTS")
    let nameSql = this.qualifiedName(node.name, node.schema)
    if (node.argTypes !== undefined) {
      for (const t of node.argTypes) validateDataType(t)
      nameSql += `(${node.argTypes.join(", ")})`
    }
    parts.push(nameSql)
    if (node.cascade) parts.push("CASCADE")
    return parts.join(" ")
  }

  /**
   * Emit `CREATE [OR REPLACE] [CONSTRAINT] TRIGGER "name" <timing>
   * <event>[ OR <event> ...][ OF "col"[, ...]] ON "table"
   * [DEFERRABLE [INITIALLY DEFERRED]] FOR EACH ROW|STATEMENT
   * [WHEN (expr)] EXECUTE FUNCTION "fn"(args)`.
   */
  private printCreateTrigger(node: CreateTriggerNode): string {
    assertFeature(this.info, "CREATE_TRIGGER")
    validateFunctionName(node.name)
    if (!node.table) {
      throw new InvalidDdlError(
        `CREATE TRIGGER "${node.name}": .on(table) is required before compiling.`,
      )
    }
    if (!node.functionName) {
      throw new InvalidDdlError(
        `CREATE TRIGGER "${node.name}": .executeFunction(name) is required before compiling.`,
      )
    }
    validateFunctionName(node.functionName)
    if (node.functionSchema !== undefined) {
      validateFunctionName(node.functionSchema)
    }
    if (!node.events || node.events.length === 0) {
      throw new InvalidDdlError(
        `CREATE TRIGGER "${node.name}": at least one event (INSERT / UPDATE / DELETE / TRUNCATE) is required.`,
      )
    }
    if (node.timing !== "BEFORE" && node.timing !== "AFTER" && node.timing !== "INSTEAD OF") {
      throw new InvalidDdlError(
        `CREATE TRIGGER "${node.name}": timing must be BEFORE / AFTER / INSTEAD OF, got ${JSON.stringify(node.timing)}.`,
      )
    }
    if (node.forEach !== "ROW" && node.forEach !== "STATEMENT") {
      throw new InvalidDdlError(
        `CREATE TRIGGER "${node.name}": forEach must be ROW or STATEMENT, got ${JSON.stringify(node.forEach)}.`,
      )
    }
    if (node.updateOf && node.updateOf.length > 0 && !node.events.includes("UPDATE")) {
      throw new InvalidDdlError(
        `CREATE TRIGGER "${node.name}": UPDATE OF column list is only valid with the UPDATE event.`,
      )
    }
    for (const e of node.events) {
      if (e !== "INSERT" && e !== "UPDATE" && e !== "DELETE" && e !== "TRUNCATE") {
        throw new InvalidDdlError(
          `CREATE TRIGGER "${node.name}": event must be INSERT / UPDATE / DELETE / TRUNCATE, got ${JSON.stringify(e)}.`,
        )
      }
    }
    if (node.constraint?.deferrable) {
      // PG: `CONSTRAINT TRIGGER` must be AFTER + FOR EACH ROW.
      if (node.timing !== "AFTER") {
        throw new InvalidDdlError(
          `CREATE CONSTRAINT TRIGGER "${node.name}": timing must be AFTER (constraint triggers fire at commit / row time).`,
        )
      }
      if (node.forEach !== "ROW") {
        throw new InvalidDdlError(
          `CREATE CONSTRAINT TRIGGER "${node.name}": granularity must be FOR EACH ROW.`,
        )
      }
    }

    const parts: string[] = ["CREATE"]
    if (node.orReplace) parts.push("OR REPLACE")
    if (node.constraint?.deferrable) parts.push("CONSTRAINT")
    parts.push("TRIGGER", quoteIdentifier(node.name, this.dialect))

    parts.push(node.timing)
    // events joined by `OR`. For UPDATE-with-columns we attach the
    // `OF col1, col2` suffix to the UPDATE token only.
    const eventTokens = node.events.map((e) => {
      if (e === "UPDATE" && node.updateOf && node.updateOf.length > 0) {
        const cols = node.updateOf.map((c) => quoteIdentifier(c, this.dialect)).join(", ")
        return `UPDATE OF ${cols}`
      }
      return e
    })
    parts.push(eventTokens.join(" OR "))

    parts.push("ON", this.qualifiedName(node.table, node.schema))

    if (node.constraint?.deferrable) {
      parts.push("DEFERRABLE")
      if (node.constraint.initiallyDeferred) parts.push("INITIALLY DEFERRED")
    }

    parts.push("FOR EACH", node.forEach)

    if (node.when !== undefined) {
      parts.push("WHEN", `(${this.printExpr(node.when)})`)
    }

    const fnRef = this.qualifiedName(node.functionName, node.functionSchema)
    const callArgs = node.functionArgs
      ? node.functionArgs.map((a) => this.printExpr(a)).join(", ")
      : ""
    parts.push("EXECUTE FUNCTION", `${fnRef}(${callArgs})`)

    return parts.join(" ")
  }

  private printDropTrigger(node: DropTriggerNode): string {
    assertFeature(this.info, "CREATE_TRIGGER")
    validateFunctionName(node.name)
    if (!node.table) {
      throw new InvalidDdlError(
        `DROP TRIGGER "${node.name}": .on(table) is required before compiling.`,
      )
    }
    const parts: string[] = ["DROP TRIGGER"]
    if (node.ifExists) parts.push("IF EXISTS")
    parts.push(quoteIdentifier(node.name, this.dialect))
    parts.push("ON", this.qualifiedName(node.table, node.schema))
    if (node.cascade) parts.push("CASCADE")
    return parts.join(" ")
  }

  /** Raw SQL may hold an OR, which binds weaker than the AND or NOT around it. */
  private printOperand(node: import("../ast/nodes.ts").ExpressionNode, op: string): string {
    const printed = this.printExpr(node)
    return node.type === "raw" && (op === "AND" || op === "NOT") ? `(${printed})` : printed
  }

  private printExpr(node: import("../ast/nodes.ts").ExpressionNode): string {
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
        return `${node.name}(${node.args.map((a) => this.printExpr(a)).join(", ")})`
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
