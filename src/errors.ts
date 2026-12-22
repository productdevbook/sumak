import type { SQLDialect } from "./types.ts"
import { quote } from "./utils/quote.ts"
import { closest } from "./utils/suggest.ts"
import { utf8Length } from "./utils/utf8.ts"

export type SumakErrorCode =
  | "SUMAK_QUERY_EMPTY"
  | "SUMAK_QUERY_CONFLICT"
  | "SUMAK_QUERY_INVALID"
  | "SUMAK_QUERY_UNKNOWN_COLUMN"
  | "SUMAK_QUERY_GENERATED_COLUMN"
  | "SUMAK_QUERY_UNKNOWN_ALIAS"
  | "SUMAK_QUERY_ALL_ROWS"
  | "SUMAK_QUERY_NO_RETURNING"
  | "SUMAK_ARG_INVALID"
  | "SUMAK_EXPR_INVALID"
  | "SUMAK_AST_INVALID"
  | "SUMAK_AST_UNREACHABLE"
  | "SUMAK_INTERNAL_BUG"
  | "SUMAK_DDL_INVALID"
  | "SUMAK_DIALECT_UNSUPPORTED"
  | "SUMAK_PARAM_TYPE"
  | "SUMAK_RESULT_DECODE"
  | "SUMAK_SECURITY_UNSAFE_INPUT"
  | "SUMAK_ROW_SCOPE"
  | "SUMAK_ROW_CROSS_TENANT_JOIN"
  | "SUMAK_CONFIG_INVALID"
  | "SUMAK_CONTEXT_MISSING"
  | "SUMAK_SCHEMA_INVALID"
  | "SUMAK_VALIDATION_FAILED"
  | "SUMAK_CASL_FORBIDDEN"
  | "SUMAK_CASL_UNSUPPORTED_OPERATOR"
  | "SUMAK_CASL_NO_AST"
  | "SUMAK_DRIVER_MISSING"
  | "SUMAK_DRIVER_UNSUPPORTED"
  | "SUMAK_TX_UNSUPPORTED"
  | "SUMAK_TX_CLOSED"
  | "SUMAK_TX_NESTED_OPTIONS"
  | "SUMAK_TX_ROLLED_BACK"
  | "SUMAK_TX_CLOSE"
  | "SUMAK_CONNECTION_CLOSED"
  | "SUMAK_CONNECTION_UNSUPPORTED"
  | "SUMAK_RUN_ABORTED"
  | "SUMAK_RUN_TIMEOUT"
  | "SUMAK_ROW_NOT_FOUND"
  | "SUMAK_ROW_TOO_MANY"
  | "SUMAK_DB_UNIQUE"
  | "SUMAK_DB_FOREIGN_KEY"
  | "SUMAK_DB_NOT_NULL"
  | "SUMAK_DB_CHECK"
  | "SUMAK_DB_SERIALIZATION"
  | "SUMAK_DB_DEADLOCK"
  | "SUMAK_DB_TIMEOUT"
  | "SUMAK_DB_CANCELLED"
  | "SUMAK_DB_CONNECTION"
  | "SUMAK_DB_UNKNOWN"
  | "SUMAK_MIGRATE_STEP_FAILED"
  | "SUMAK_MIGRATE_DRIVER_REQUIRED"
  | "SUMAK_MIGRATE_RENAME"
  | "SUMAK_MIGRATE_DESTRUCTIVE"
  | "SUMAK_MIGRATE_ENUM"
  | "SUMAK_MIGRATE_PLAN_INVALID"
  | "SUMAK_MIGRATE_WOULD_FAIL"
  | "SUMAK_MIGRATE_LOCK_TIMEOUT"
  | "SUMAK_MIGRATE_FILE"
  | "SUMAK_MIGRATE_CHECKSUM"
  | "SUMAK_MIGRATE_HISTORY"
  | "SUMAK_CLI_USAGE"
  | "SUMAK_CLI_CONFIG"
  | "SUMAK_CLI_REFUSED"
  | "SUMAK_DIALECT_PARAM_LIMIT"
  | "SUMAK_DIALECT_IDENTIFIER_LENGTH"
  | "SUMAK_RESULT_NOT_SCOPED"
  | "SUMAK_RESULT_INVALID"
  | "SUMAK_CURSOR_INVALID"

/**
 * Base of every error sumak creates. Never constructed itself: each subclass
 * declares the `code` that stays stable for the life of the major version.
 */
export abstract class SumakError extends Error {
  abstract readonly code: SumakErrorCode
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options)
    this.name = "SumakError"
  }
}

/** An expression or function call is malformed: wrong argument count, an empty `case_()`, an unknown `extract()` field. */
export class InvalidExpressionError extends SumakError {
  readonly code = "SUMAK_EXPR_INVALID"
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options)
    this.name = "InvalidExpressionError"
  }
}

export class UnsupportedDialectFeatureError extends SumakError {
  readonly code = "SUMAK_DIALECT_UNSUPPORTED"
  /** The engine: `"pg"`, `"mysql"`, `"mariadb"`, `"sqlite"` or `"mssql"`. */
  readonly dialect: string
  readonly feature: string
  /** The engines that have the feature. */
  readonly alternatives: readonly string[]
  /** The first version that has the feature, when this version is older. */
  declare readonly since?: string
  constructor(
    dialect: string,
    feature: string,
    details?: {
      readonly message?: string
      readonly alternatives?: readonly string[]
      readonly since?: string
    },
  ) {
    super(details?.message ?? `${feature} is not supported in ${dialect}`)
    this.name = "UnsupportedDialectFeatureError"
    this.dialect = dialect
    this.feature = feature
    this.alternatives = Object.freeze([...(details?.alternatives ?? [])])
    if (details?.since !== undefined) this.since = details.since
  }
}

/**
 * The driver cannot do what was asked: a transaction on an HTTP driver, a statement timeout on a
 * synchronous one. Nothing was sent.
 *
 * ```ts
 * import { UnsupportedDriverFeatureError } from "sumak"
 *
 * try {
 *   await db.selectFrom("users").select("id").many({ timeoutMs: 100 })
 * } catch (error) {
 *   if (error instanceof UnsupportedDriverFeatureError) console.log(error.driver, error.feature)
 * }
 * ```
 */
export class UnsupportedDriverFeatureError extends SumakError {
  readonly code = "SUMAK_DRIVER_UNSUPPORTED"
  /** The driver's `name`; `undefined` when it gave none. */
  readonly driver: string | undefined
  readonly feature: string
  constructor(args: { driver: string | undefined; feature: string; message: string }) {
    super(args.message)
    this.name = "UnsupportedDriverFeatureError"
    this.driver = args.driver
    this.feature = args.feature
  }
}

/**
 * A statement outlived its `timeoutMs` (or `defaults.timeoutMs`), or a transaction its own. A
 * limit the database set itself is a `DbError` of kind `"timeout"`.
 *
 * ```ts
 * import { QueryTimeoutError } from "sumak"
 *
 * try {
 *   await db.selectFrom("users").select("id").many({ timeoutMs: 200, label: "ids" })
 * } catch (error) {
 *   if (!(error instanceof QueryTimeoutError)) throw error
 *   console.log(error.message) // statement timed out after 200 ms (label "ids")
 * }
 * ```
 */
export class QueryTimeoutError extends SumakError {
  readonly code = "SUMAK_RUN_TIMEOUT"
  readonly timeoutMs: number
  readonly scope: "statement" | "transaction"
  declare readonly label?: string
  constructor(args: {
    timeoutMs: number
    scope: "statement" | "transaction"
    label?: string | undefined
    cause?: unknown
  }) {
    const label = args.label === undefined ? "" : ` (label "${args.label}")`
    super(
      `${args.scope} timed out after ${args.timeoutMs} ms${label}`,
      args.cause === undefined ? undefined : { cause: args.cause },
    )
    this.name = "QueryTimeoutError"
    this.timeoutMs = args.timeoutMs
    this.scope = args.scope
    if (args.label !== undefined) this.label = args.label
  }
}

/** What went wrong in the database, the same word on every dialect. */
export type DbErrorKind =
  | "unique"
  | "foreignKey"
  | "notNull"
  | "check"
  | "serialization"
  | "deadlock"
  | "timeout"
  | "cancelled"
  | "connection"
  | "unknown"

type DbErrorCode = Extract<SumakErrorCode, `SUMAK_DB_${string}`>

const DB_ERRORS: Record<DbErrorKind, readonly [DbErrorCode, string]> = {
  unique: ["SUMAK_DB_UNIQUE", "unique constraint violated"],
  foreignKey: ["SUMAK_DB_FOREIGN_KEY", "foreign key constraint violated"],
  notNull: ["SUMAK_DB_NOT_NULL", "not-null constraint violated"],
  check: ["SUMAK_DB_CHECK", "check constraint violated"],
  serialization: ["SUMAK_DB_SERIALIZATION", "transaction could not be serialized"],
  deadlock: ["SUMAK_DB_DEADLOCK", "deadlock detected"],
  timeout: ["SUMAK_DB_TIMEOUT", "statement timed out"],
  cancelled: ["SUMAK_DB_CANCELLED", "statement was cancelled"],
  connection: ["SUMAK_DB_CONNECTION", "connection failed"],
  unknown: ["SUMAK_DB_UNKNOWN", "database error"],
}

/**
 * The database or its client failed. `kind` is the same word on every dialect, `sql` is the
 * statement and `cause` the client's own error, untouched. The message never holds a value;
 * `cause` can.
 *
 * ```ts
 * import { DbError } from "sumak"
 *
 * try {
 *   await db.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).exec()
 * } catch (error) {
 *   if (!(error instanceof DbError) || error.kind !== "unique") throw error
 *   console.log(error.constraint, error.columns) // users_email_key [ "email" ]
 * }
 * ```
 */
export class DbError extends SumakError {
  readonly code: DbErrorCode
  readonly kind: DbErrorKind
  readonly dialect: SQLDialect
  /** The statement with placeholders and no values. Empty when no statement was involved. */
  readonly sql: string
  /** The bound values, only with `sumak({ errors: { params: true } })`. */
  declare readonly params?: readonly unknown[]
  /** The client's own code: a SQLSTATE, a MySQL or SQL Server error number, a SQLite result code name. */
  declare readonly nativeCode?: string | number
  declare readonly constraint?: string
  declare readonly table?: string
  /** The columns, as the keys of the schema where the table is in it. */
  declare readonly columns?: readonly string[]
  /** How often the transaction ran, when `retry` had no attempt left. */
  declare readonly attempts?: number
  /**
   * The position, from 0, of the statement that failed in a `db.batch()`, or of the INSERT in a
   * `db.insertMany()` or `db.copyInto()`; absent when the driver does not say.
   */
  declare readonly batchIndex?: number
  /** @internal sumak creates it. */
  constructor(args: {
    kind: DbErrorKind
    dialect: SQLDialect
    sql: string
    cause: unknown
    params?: readonly unknown[] | undefined
    nativeCode?: string | number | undefined
    constraint?: string | undefined
    table?: string | undefined
    columns?: readonly string[] | undefined
  }) {
    const [code, text] = DB_ERRORS[args.kind]
    const parts: string[] = []
    if (args.constraint !== undefined) parts.push(`constraint "${args.constraint}"`)
    if (args.table !== undefined) parts.push(`table "${args.table}"`)
    if (args.nativeCode !== undefined) parts.push(`code ${args.nativeCode}`)
    super(parts.length === 0 ? text : `${text} (${parts.join(", ")})`, { cause: args.cause })
    this.name = "DbError"
    this.code = code
    this.kind = args.kind
    this.dialect = args.dialect
    this.sql = args.sql
    if (args.params !== undefined) this.params = args.params
    if (args.nativeCode !== undefined) this.nativeCode = args.nativeCode
    if (args.constraint !== undefined) this.constraint = args.constraint
    if (args.table !== undefined) this.table = args.table
    if (args.columns !== undefined) this.columns = args.columns
  }
}

export class TransactionNotSupportedError extends SumakError {
  readonly code = "SUMAK_TX_UNSUPPORTED"
  constructor() {
    super(
      'this driver may run statements on several connections; implement Driver.transaction() or declare connection: "single"',
    )
    this.name = "TransactionNotSupportedError"
  }
}

export class TransactionClosedError extends SumakError {
  readonly code = "SUMAK_TX_CLOSED"
  constructor() {
    super("this transaction has ended; use the instance passed to the callback only inside it")
    this.name = "TransactionClosedError"
  }
}

export class ConnectionClosedError extends SumakError {
  readonly code = "SUMAK_CONNECTION_CLOSED"
  constructor(
    message = "this connection has been released; use the instance passed to db.connection() only inside its callback",
  ) {
    super(message)
    this.name = "ConnectionClosedError"
  }
}

/** `close()` was called on the instance of a transaction or of `db.connection()`. */
export class TransactionCloseError extends SumakError {
  readonly code = "SUMAK_TX_CLOSE"
  constructor() {
    super(
      "a transaction-scoped instance cannot close the driver; close the instance sumak() returned",
    )
    this.name = "TransactionCloseError"
  }
}

export class NestedTransactionOptionsError extends SumakError {
  readonly code = "SUMAK_TX_NESTED_OPTIONS"
  constructor() {
    super(
      "a nested transaction is a savepoint and takes no options; set them on the outermost db.transaction()",
    )
    this.name = "NestedTransactionOptionsError"
  }
}

export class TransactionRolledBackError extends SumakError {
  readonly code = "SUMAK_TX_ROLLED_BACK"
  constructor(
    message = "COMMIT was rolled back by the server because an earlier statement in this transaction failed",
  ) {
    super(message)
    this.name = "TransactionRolledBackError"
  }
}

export class ConnectionNotSupportedError extends SumakError {
  readonly code = "SUMAK_CONNECTION_UNSUPPORTED"
  constructor(
    message = 'this driver cannot pin a connection; implement Driver.pin() or declare connection: "single"',
  ) {
    super(message)
    this.name = "ConnectionNotSupportedError"
  }
}

/** A builder or `build()` lacks something the statement needs: no column, no row, no WHEN branch. */
export class EmptyQueryError extends SumakError {
  readonly code = "SUMAK_QUERY_EMPTY"
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options)
    this.name = "EmptyQueryError"
  }
}

/** Two parts of one statement exclude each other or repeat a name. */
export class ConflictingClausesError extends SumakError {
  readonly code = "SUMAK_QUERY_CONFLICT"
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options)
    this.name = "ConflictingClausesError"
  }
}

/** The parts of a statement are valid and the statement is not. */
export class InvalidQueryError extends SumakError {
  readonly code = "SUMAK_QUERY_INVALID"
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options)
    this.name = "InvalidQueryError"
  }
}

export class UnknownColumnError extends SumakError {
  readonly code = "SUMAK_QUERY_UNKNOWN_COLUMN"
  readonly table: string
  readonly column: string
  constructor(args: {
    table: string | readonly string[]
    column: string
    known?: Iterable<string> | undefined
  }) {
    const tables = typeof args.table === "string" ? [args.table] : args.table
    const near = closest(args.column, args.known ?? [])
    super(
      `${quote(args.column)} is not a column of ${tables.map((t) => `"${t}"`).join(" or ")}${
        near === undefined ? "" : `. Did you mean "${near}"?`
      }`,
    )
    this.name = "UnknownColumnError"
    this.table = tables.join(", ")
    this.column = args.column
  }
}

export class GeneratedColumnError extends SumakError {
  readonly code = "SUMAK_QUERY_GENERATED_COLUMN"
  readonly table: string
  readonly column: string
  constructor(args: { table: string; column: string }) {
    super(`"${args.column}" of "${args.table}" is generated and cannot be written`)
    this.name = "GeneratedColumnError"
    this.table = args.table
    this.column = args.column
  }
}

export class UnknownAliasError extends SumakError {
  readonly code = "SUMAK_QUERY_UNKNOWN_ALIAS"
  readonly alias: string
  constructor(args: { alias: string; inScope: readonly string[] }) {
    super(
      `${quote(args.alias)} is not a table in scope here. In scope: ${args.inScope.map((a) => `"${a}"`).join(", ")}.`,
    )
    this.name = "UnknownAliasError"
    this.alias = args.alias
  }
}

export class AllRowsError extends SumakError {
  readonly code = "SUMAK_QUERY_ALL_ROWS"
  readonly statement: "UPDATE" | "DELETE"
  readonly table: string
  constructor(args: { statement: "UPDATE" | "DELETE"; table: string }) {
    const verb = args.statement === "UPDATE" ? "UPDATE" : "DELETE FROM"
    super(
      `${verb} ${args.table} has no WHERE after compilation; call .allRows() to write every row`,
    )
    this.name = "AllRowsError"
    this.statement = args.statement
    this.table = args.table
  }
}

export class NoReturningError extends SumakError {
  readonly code = "SUMAK_QUERY_NO_RETURNING"
  constructor(statement: string) {
    super(`${statement.toUpperCase()} without RETURNING has no rows; use .exec()`)
    this.name = "NoReturningError"
  }
}

/** A call got a value of the wrong type or shape. */
export class InvalidArgumentError extends SumakError {
  readonly code = "SUMAK_ARG_INVALID"
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options)
    this.name = "InvalidArgumentError"
  }
}

/** A hand-built or plugin-built AST cannot be printed. */
export class InvalidNodeError extends SumakError {
  readonly code = "SUMAK_AST_INVALID"
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options)
    this.name = "InvalidNodeError"
  }
}

/**
 * Thrown when an AST traversal reaches a node type it doesn't handle.
 *
 * Paired with {@link assertNever} / `const _: never = node` patterns in
 * switch statements: if a new variant is added to an AST union without
 * updating every switch, the compiler errors at the `never` assignment.
 * This error is the runtime backstop for the rare case where a node
 * slips through (e.g. a plugin synthesizes a shape the type system
 * didn't cover).
 */
export class UnreachableNodeError extends SumakError {
  readonly code = "SUMAK_AST_UNREACHABLE"
  constructor(node: { type?: string } | unknown, context?: string) {
    const kind =
      node && typeof node === "object" && "type" in node
        ? String((node as { type: unknown }).type)
        : typeof node
    const prefix = context ? `${context}: ` : ""
    super(`${prefix}unhandled AST node kind "${kind}"`)
    this.name = "UnreachableNodeError"
  }
}

/** An invariant of sumak itself failed; never caused by user input. */
export class InternalError extends SumakError {
  readonly code = "SUMAK_INTERNAL_BUG"
  constructor(what: string) {
    super(
      `internal error: ${what}. This is a sumak bug; report it at https://github.com/productdevbook/sumak/issues`,
    )
    this.name = "InternalError"
  }
}

/** A DDL builder or node is incomplete or contradictory. */
export class InvalidDdlError extends SumakError {
  readonly code = "SUMAK_DDL_INVALID"
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options)
    this.name = "InvalidDdlError"
  }
}

export class InvalidParameterError extends SumakError {
  readonly code = "SUMAK_PARAM_TYPE"
  readonly position: number
  constructor(args: { position: number; message: string }) {
    super(args.message)
    this.name = "InvalidParameterError"
    this.position = args.position
  }
}

/**
 * A value a driver returned could not become the type its column declares: a `bigint` column in
 * `number` mode past 2^53, invalid JSON, `infinity` in a timestamp. The message never holds the value.
 */
export class ResultDecodeError extends SumakError {
  readonly code = "SUMAK_RESULT_DECODE"
  /** The table the column belongs to; `undefined` for a computed column. */
  readonly table: string | undefined
  /** The column, or the output name of a computed one; `undefined` until a result plan names it. */
  readonly column: string | undefined
  /** The `name` of the codec that refused. */
  readonly codec: string
  readonly reason: string
  constructor(args: {
    codec: string
    reason: string
    table?: string | undefined
    column?: string | undefined
    cause?: unknown
  }) {
    const where =
      args.column === undefined
        ? "a result value"
        : `column "${args.table === undefined ? args.column : `${args.table}.${args.column}`}"`
    super(`${where} could not be decoded by the "${args.codec}" codec: ${args.reason}`, {
      cause: args.cause,
    })
    this.name = "ResultDecodeError"
    this.table = args.table
    this.column = args.column
    this.codec = args.codec
    this.reason = args.reason
  }
}

export abstract class SecurityError extends SumakError {}

export class UnsafeInputError extends SecurityError {
  readonly code = "SUMAK_SECURITY_UNSAFE_INPUT"
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options)
    this.name = "UnsafeInputError"
  }
}

/**
 * Thrown by {@link multiTenant}({ strict: true }) when a query JOINs a
 * table that isn't in the plugin's tenant-aware allow-list. Without
 * strict mode this situation is silent — the JOINed table has no
 * tenant filter, and cross-tenant rows can leak through. Strict mode
 * refuses to compile the query; callers with a legitimate reason can
 * use the `.crossTenant({ reason })` builder escape hatch.
 */
export class CrossTenantJoinError extends SecurityError {
  readonly code = "SUMAK_ROW_CROSS_TENANT_JOIN"
  readonly table: string
  readonly joinedTable: string
  constructor(args: { table: string; joinedTable: string }) {
    super(
      `multiTenant({ strict: true }): cannot JOIN ${args.table} with ${args.joinedTable} — ` +
        `${args.joinedTable} is not in the tenant-aware tables list. This would leak rows ` +
        `across tenants. Either add ${args.joinedTable} to the plugin's \`tables\` list, or ` +
        `opt out explicitly with \`.crossTenant({ reason: "..." })\` on the builder.`,
    )
    this.name = "CrossTenantJoinError"
    this.table = args.table
    this.joinedTable = args.joinedTable
  }
}

/**
 * Thrown by the row-scoping plugins ({@link multiTenant}, {@link caslAuthz}) when a
 * query would leave a configured table unfiltered, or would write a tenant
 * value other than the current one. Compilation refuses instead of emitting
 * SQL that silently reads or changes rows outside the caller's scope.
 */
export class RowScopeError extends SecurityError {
  readonly code = "SUMAK_ROW_SCOPE"
  readonly plugin: string
  readonly table: string
  readonly reason: string
  constructor(args: { plugin: string; table: string; reason: string }) {
    super(`${args.plugin}: cannot scope "${args.table}" — ${args.reason}`)
    this.name = "RowScopeError"
    this.plugin = args.plugin
    this.table = args.table
    this.reason = args.reason
  }
}

/**
 * A result plugin cannot map an output to the columns it must change: the rows of a raw
 * statement have no column map, or an output computes from a configured column in a way that
 * cannot be masked as a value. It throws instead of returning the data as it came.
 */
export class RawResultNotScopedError extends SumakError {
  readonly code = "SUMAK_RESULT_NOT_SCOPED"
  readonly plugin: string
  readonly columns: readonly string[]
  /** The output that reads a configured column; `undefined` for the rows of a raw statement. */
  readonly output: string | undefined
  constructor(args: {
    plugin: string
    columns: readonly string[]
    output?: string
    message?: string
  }) {
    const list = args.columns.map((c) => `"${c}"`).join(", ")
    super(
      args.message ??
        (args.output === undefined
          ? `${args.plugin}: the rows of a raw statement have no column map, and none of ${list} is among their columns; pass \`raw: "byName"\` to dataMasking() to mask the configured names and return the other columns as they are`
          : `${args.plugin}: output "${args.output}" is computed from ${list}, so its value cannot be masked; select the column itself or leave it out`),
    )
    this.name = "RawResultNotScopedError"
    this.plugin = args.plugin
    this.columns = args.columns
    this.output = args.output
  }
}

/** The migration plan cannot be built from these two schemas. */
export class InvalidMigrationPlanError extends SumakError {
  readonly code = "SUMAK_MIGRATE_PLAN_INVALID"
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options)
    this.name = "InvalidMigrationPlanError"
  }
}

/** A CASL rule has conditions but no `ast`. */
export class MissingCaslAstError extends SumakError {
  readonly code = "SUMAK_CASL_NO_AST"
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options)
    this.name = "MissingCaslAstError"
  }
}

/** `sumak()`, a plugin, `db.use()` or a migration option is wrong. */
export class InvalidConfigError extends SumakError {
  readonly code = "SUMAK_CONFIG_INVALID"
  declare readonly option?: string
  constructor(message: string, option?: string) {
    super(message)
    this.name = "InvalidConfigError"
    if (option !== undefined) this.option = option
  }
}

/** A statement binds more values, or more `VALUES` rows, than the database accepts. */
export class ParameterLimitError extends SumakError {
  readonly code = "SUMAK_DIALECT_PARAM_LIMIT"
  readonly dialect: string
  readonly limit: number
  readonly count: number
  /** `"parameters"` for bound values, `"rows"` for the rows of an `INSERT … VALUES`. */
  readonly kind: "parameters" | "rows"
  constructor(args: {
    dialect: string
    limit: number
    count: number
    kind?: "parameters" | "rows"
    message: string
  }) {
    super(args.message)
    this.name = "ParameterLimitError"
    this.dialect = args.dialect
    this.limit = args.limit
    this.count = args.count
    this.kind = args.kind ?? "parameters"
  }
}

/** A name is longer than the database allows. A name the user wrote is never shortened. */
export class IdentifierTooLongError extends SumakError {
  readonly code = "SUMAK_DIALECT_IDENTIFIER_LENGTH"
  readonly dialect: string
  readonly identifier: string
  readonly limit: number
  readonly unit: "bytes" | "characters"
  constructor(args: {
    dialect: string
    identifier: string
    limit: number
    unit: "bytes" | "characters"
  }) {
    const length = args.unit === "bytes" ? utf8Length(args.identifier) : args.identifier.length
    super(
      `The name ${quote(args.identifier)} is ${length} ${args.unit} long; ${args.dialect} allows ${args.limit}. Use a shorter name.`,
    )
    this.name = "IdentifierTooLongError"
    this.dialect = args.dialect
    this.identifier = args.identifier
    this.limit = args.limit
    this.unit = args.unit
  }
}

/** A plugin needs request context that is not there. */
export class MissingContextError extends SumakError {
  readonly code = "SUMAK_CONTEXT_MISSING"
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options)
    this.name = "MissingContextError"
  }
}

/** `defineSchema()` and its chained calls got a contradiction. */
export class InvalidSchemaError extends SumakError {
  readonly code = "SUMAK_SCHEMA_INVALID"
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options)
    this.name = "InvalidSchemaError"
  }
}

/**
 * Thrown by the {@link validators} plugin when a value supplied to an
 * INSERT or UPDATE fails one of its per-column validator predicates.
 *
 * Carries the offending `table` and `column` plus the validator's own
 * message so callers can surface a precise error to the user. The
 * `message` defaults to `"<table>.<column>: invalid value"` if the
 * validator returned `false` instead of a string.
 *
 * The error is raised eagerly at `.toSQL()` / compile time — well before
 * the query reaches the database — so bad input never costs a round trip.
 */
export class ValidationError extends SumakError {
  readonly code = "SUMAK_VALIDATION_FAILED"
  readonly table: string
  readonly column: string
  /** The refused value, only with `sumak({ errors: { params: true } })`. */
  declare readonly value?: unknown
  constructor(args: { table: string; column: string; value?: unknown; message: string }) {
    super(`${args.table}.${args.column}: ${args.message}`)
    this.name = "ValidationError"
    this.table = args.table
    this.column = args.column
    if ("value" in args) this.value = args.value
  }
}

/**
 * A row does not match the schema of `.validateWith()`. It holds what the schema reported and no
 * row: the issues are reduced to their `message` and `path`.
 */
export class ResultValidationError extends SumakError {
  readonly code = "SUMAK_RESULT_INVALID"
  /** The position of the row in the result, from 0. */
  readonly rowIndex: number
  readonly issues: readonly { readonly message: string; readonly path?: readonly PropertyKey[] }[]
  constructor(args: { rowIndex: number; issues: ResultValidationError["issues"] }) {
    const at = [...new Set(args.issues.map((i) => (i.path ?? []).map(String).join(".")))]
    const named = at.filter((path) => path !== "")
    super(
      `row ${args.rowIndex} does not match the schema of .validateWith()${named.length === 0 ? "" : `: ${named.join(", ")}`}`,
    )
    this.name = "ResultValidationError"
    this.rowIndex = args.rowIndex
    this.issues = Object.freeze([...args.issues])
  }
}

/** A cursor given to `.page()` was not made by this query, or was changed. No statement has run. */
export class InvalidCursorError extends SumakError {
  readonly code = "SUMAK_CURSOR_INVALID"
  constructor(reason: string) {
    super(`the cursor is not valid: ${reason}`)
    this.name = "InvalidCursorError"
  }
}

/**
 * Exhaustiveness helper. Use in the `default:` branch of a switch over a
 * discriminated union — TypeScript errors at compile time if a variant
 * was missed, and throws {@link UnreachableNodeError} at runtime as a
 * safety net for shapes that slip past the type system.
 */
export function assertNever(node: never, context?: string): never {
  throw new UnreachableNodeError(node as unknown, context)
}
