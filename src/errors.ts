export class SumakError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SumakError"
  }
}

export class InvalidExpressionError extends SumakError {
  constructor(message: string) {
    super(message)
    this.name = "InvalidExpressionError"
  }
}

export class UnsupportedDialectFeatureError extends SumakError {
  constructor(dialect: string, feature: string) {
    super(`${feature} is not supported in ${dialect}`)
    this.name = "UnsupportedDialectFeatureError"
  }
}

export class TransactionNotSupportedError extends SumakError {
  constructor() {
    super(
      'this driver may run statements on several connections; implement Driver.transaction() or declare connection: "single"',
    )
    this.name = "TransactionNotSupportedError"
  }
}

export class TransactionClosedError extends SumakError {
  constructor() {
    super("this transaction has ended; use the instance passed to the callback only inside it")
    this.name = "TransactionClosedError"
  }
}

export class ConnectionClosedError extends SumakError {
  constructor() {
    super(
      "this connection has been released; use the instance passed to db.connection() only inside its callback",
    )
    this.name = "ConnectionClosedError"
  }
}

export class EmptyQueryError extends SumakError {
  constructor(queryType: string, missing?: string) {
    const detail = missing
      ? `missing required clause — ${missing} must be set first`
      : "missing required clauses"
    super(`Cannot build ${queryType}: ${detail}`)
    this.name = "EmptyQueryError"
  }
}

export class SecurityError extends SumakError {
  constructor(message: string) {
    super(message)
    this.name = "SecurityError"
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
 * Thrown by the {@link validators} plugin when a value supplied to an
 * INSERT or UPDATE fails one of its per-column validator predicates.
 *
 * Carries the offending `table` / `column` / `value` plus the validator's
 * own message so callers can surface a precise error to the user. The
 * `message` defaults to `"<table>.<column>: invalid value"` if the
 * validator returned `false` instead of a string.
 *
 * The error is raised eagerly at `.toSQL()` / compile time — well before
 * the query reaches the database — so bad input never costs a round trip.
 */
export class ValidationError extends SumakError {
  readonly table: string
  readonly column: string
  readonly value: unknown
  constructor(args: { table: string; column: string; value: unknown; message: string }) {
    super(`${args.table}.${args.column}: ${args.message}`)
    this.name = "ValidationError"
    this.table = args.table
    this.column = args.column
    this.value = args.value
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

/**
 * Exhaustiveness helper. Use in the `default:` branch of a switch over a
 * discriminated union — TypeScript errors at compile time if a variant
 * was missed, and throws {@link UnreachableNodeError} at runtime as a
 * safety net for shapes that slip past the type system.
 */
export function assertNever(node: never, context?: string): never {
  throw new UnreachableNodeError(node as unknown, context)
}
