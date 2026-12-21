import * as cli from "../src/cli/index.ts"
import { SumakError } from "../src/errors.ts"
import * as main from "../src/index.ts"
import * as migrate from "../src/migrate.ts"

type Entry = "sumak" | "sumak/migrate" | "sumak/cli"

export interface ErrorSample {
  readonly name: string
  readonly entry: Entry
  readonly make: () => SumakError
  readonly when: string
}

const {
  AbortError,
  AllRowsError,
  ConflictingClausesError,
  ConnectionClosedError,
  ConnectionNotSupportedError,
  CrossTenantJoinError,
  DbError,
  EmptyQueryError,
  ForbiddenByCaslError,
  GeneratedColumnError,
  IdentifierTooLongError,
  InternalError,
  InvalidArgumentError,
  InvalidConfigError,
  InvalidCursorError,
  InvalidDdlError,
  InvalidExpressionError,
  InvalidNodeError,
  InvalidParameterError,
  InvalidQueryError,
  InvalidSchemaError,
  MissingCaslAstError,
  MissingContextError,
  MissingDriverError,
  NestedTransactionOptionsError,
  NoReturningError,
  NotFoundError,
  ParameterLimitError,
  QueryTimeoutError,
  RawResultNotScopedError,
  ResultDecodeError,
  ResultValidationError,
  RowScopeError,
  TooManyRowsError,
  TransactionClosedError,
  TransactionCloseError,
  TransactionNotSupportedError,
  TransactionRolledBackError,
  UnknownAliasError,
  UnknownColumnError,
  UnreachableNodeError,
  UnsafeInputError,
  UnsupportedCaslOperatorError,
  UnsupportedDialectFeatureError,
  UnsupportedDriverFeatureError,
  ValidationError,
} = main
const {
  InvalidMigrationPlanError,
  MigrationChecksumError,
  MigrationFileError,
  MigrationHistoryError,
  MigrationLockTimeoutError,
  MigrationRenameError,
  MigrationRequiresDriverError,
  MigrationStepError,
  MigrationWouldFailError,
  DestructiveMigrationError,
  EnumMigrationError,
} = migrate
const { CliError } = cli

const DB_ERRORS: readonly (readonly [main.DbErrorKind, string])[] = [
  ["unique", "A unique constraint or primary key refused a row."],
  ["foreignKey", "A foreign key refused a row, or the removal of a row another one points to."],
  ["notNull", "A NOT NULL column got no value."],
  ["check", "A CHECK or exclusion constraint refused a row."],
  ["serialization", "The transaction conflicts with a concurrent one; run it again."],
  ["deadlock", "The database ended the transaction to break a deadlock; run it again."],
  ["timeout", "The database gave up waiting: a lock wait or its own statement timeout."],
  ["cancelled", "The statement was cancelled on the server by someone else."],
  ["connection", "The connection could not be made or was lost."],
  ["unknown", "Any other database error; `nativeCode` and `cause` say which."],
]

export const ERROR_SAMPLES: readonly ErrorSample[] = [
  {
    name: "AbortError",
    entry: "sumak",
    make: () => new AbortError(),
    when: 'The caller\'s `AbortSignal` fired; `name` stays `"AbortError"`.',
  },
  {
    name: "AllRowsError",
    entry: "sumak",
    make: () => new AllRowsError({ statement: "UPDATE", table: "users" }),
    when: "An UPDATE or DELETE has no filter of its own and no `.allRows()`.",
  },
  {
    name: "ConflictingClausesError",
    entry: "sumak",
    make: () => new ConflictingClausesError("x"),
    when: "Two parts of one statement exclude each other or repeat a name.",
  },
  {
    name: "ConnectionClosedError",
    entry: "sumak",
    make: () => new ConnectionClosedError(),
    when: "A pinned instance is used after its `db.connection()` callback settled, or any instance after `db.close()`.",
  },
  {
    name: "ConnectionNotSupportedError",
    entry: "sumak",
    make: () => new ConnectionNotSupportedError(),
    when: "`db.connection()` or a migration lock on a driver that cannot pin a connection.",
  },
  {
    name: "CrossTenantJoinError",
    entry: "sumak",
    make: () => new CrossTenantJoinError({ table: "a", joinedTable: "b" }),
    when: "`multiTenant({ strict: true })` sees a listed and an unlisted table in one SELECT.",
  },
  {
    name: "EmptyQueryError",
    entry: "sumak",
    make: () => new EmptyQueryError("x"),
    when: "A builder lacks something the statement needs: no column, no row, no WHEN branch.",
  },
  {
    name: "ForbiddenByCaslError",
    entry: "sumak",
    make: () => new ForbiddenByCaslError("read", "Post"),
    when: "No CASL rule allows the action.",
  },
  {
    name: "GeneratedColumnError",
    entry: "sumak",
    make: () => new GeneratedColumnError({ table: "t", column: "c" }),
    when: "`values()`, `set()` or an upsert writes a `generatedAlwaysAs` column.",
  },
  {
    name: "IdentifierTooLongError",
    entry: "sumak",
    make: () =>
      new IdentifierTooLongError({
        dialect: "pg",
        identifier: "x".repeat(64),
        limit: 63,
        unit: "bytes",
      }),
    when: "A table, column or alias is longer than the database allows: 63 bytes on PostgreSQL, 64 characters on MySQL, 128 on SQL Server.",
  },
  {
    name: "InternalError",
    entry: "sumak",
    make: () => new InternalError("x"),
    when: "An invariant of sumak itself failed; a sumak bug, never caused by user input.",
  },
  {
    name: "InvalidArgumentError",
    entry: "sumak",
    make: () => new InvalidArgumentError("x"),
    when: "A call got a value of the wrong type or shape.",
  },
  {
    name: "InvalidConfigError",
    entry: "sumak",
    make: () => new InvalidConfigError("x"),
    when: "`sumak()`, a plugin, `db.use()` or a migration option is wrong.",
  },
  {
    name: "InvalidCursorError",
    entry: "sumak",
    make: () => new InvalidCursorError("x"),
    when: "`.page()` got a cursor that is damaged, of another ordering, or signed with another secret.",
  },
  {
    name: "InvalidDdlError",
    entry: "sumak",
    make: () => new InvalidDdlError("x"),
    when: "A DDL builder or node is incomplete or contradictory.",
  },
  {
    name: "InvalidExpressionError",
    entry: "sumak",
    make: () => new InvalidExpressionError("x"),
    when: "An expression or function call is malformed.",
  },
  {
    name: "InvalidMigrationPlanError",
    entry: "sumak/migrate",
    make: () => new InvalidMigrationPlanError("x"),
    when: "A plan cannot be built from the two schemas.",
  },
  {
    name: "InvalidNodeError",
    entry: "sumak",
    make: () => new InvalidNodeError("x"),
    when: "A hand-built or plugin-built AST cannot be printed.",
  },
  {
    name: "InvalidParameterError",
    entry: "sumak",
    make: () => new InvalidParameterError({ position: 1, message: "x" }),
    when: "A bound value is not one sumak binds.",
  },
  {
    name: "InvalidQueryError",
    entry: "sumak",
    make: () => new InvalidQueryError("x"),
    when: "The parts of a statement are valid and the statement is not.",
  },
  {
    name: "InvalidSchemaError",
    entry: "sumak",
    make: () => new InvalidSchemaError("x"),
    when: "`defineSchema()` or a chained call got a contradiction.",
  },
  {
    name: "MigrationChecksumError",
    entry: "sumak/migrate",
    make: () => new MigrationChecksumError("x.sql", "was edited after it was applied"),
    when: "A migration file was edited after it was applied, or differs from `sumak.sum`.",
  },
  {
    name: "MigrationFileError",
    entry: "sumak/migrate",
    make: () => new MigrationFileError("x", "x.sql"),
    when: "A migration file, `sumak.sum` or a snapshot has a name, header, dialect or version that cannot be used.",
  },
  {
    name: "MigrationHistoryError",
    entry: "sumak/migrate",
    make: () => new MigrationHistoryError("x"),
    when: "The files and the history do not fit: a file is missing, older than an applied one or half applied, or two follow the same one.",
  },
  {
    name: "MigrationLockTimeoutError",
    entry: "sumak/migrate",
    make: () => new MigrationLockTimeoutError({ key: "sumak-migrate", timeoutMs: 30000 }),
    when: "Another migration holds the migration lock; nothing was applied.",
  },
  {
    name: "MigrationRenameError",
    entry: "sumak/migrate",
    make: () => new MigrationRenameError("t.c", "x"),
    when: "A `renames` entry names nothing.",
  },
  {
    name: "MigrationRequiresDriverError",
    entry: "sumak/migrate",
    make: () => new MigrationRequiresDriverError("applyMigration"),
    when: "`applyMigration`, `runPlan` or `readLiveSchema` without a driver.",
  },
  {
    name: "MigrationWouldFailError",
    entry: "sumak/migrate",
    make: () =>
      new MigrationWouldFailError({ reason: "null", table: "t", columns: ["c"], count: 1 }),
    when: "A NULL in a column that becomes NOT NULL, or duplicates under a new unique key; nothing was applied.",
  },
  {
    name: "MigrationStepError",
    entry: "sumak/migrate",
    make: () =>
      new MigrationStepError({
        index: 0,
        total: 1,
        sql: "x",
        applied: [],
        transactional: true,
        dialect: "pg",
        cause: undefined,
      }),
    when: "A migration statement failed.",
  },
  {
    name: "MissingCaslAstError",
    entry: "sumak",
    make: () => new MissingCaslAstError("x"),
    when: "A CASL rule has conditions but no `ast`.",
  },
  {
    name: "MissingContextError",
    entry: "sumak",
    make: () => new MissingContextError("x"),
    when: "A plugin needs request context that is not there.",
  },
  {
    name: "MissingDriverError",
    entry: "sumak",
    make: () => new MissingDriverError(),
    when: "A method that runs a statement is called on an instance built without `driver`.",
  },
  {
    name: "NestedTransactionOptionsError",
    entry: "sumak",
    make: () => new NestedTransactionOptionsError(),
    when: "A nested `transaction()` got options.",
  },
  {
    name: "NoReturningError",
    entry: "sumak",
    make: () => new NoReturningError("insert"),
    when: "`.many()`, `.one()` or `.first()` on a write without `returning()`.",
  },
  {
    name: "NotFoundError",
    entry: "sumak",
    make: () => new NotFoundError("select 1"),
    when: "`.one()` got no row.",
  },
  {
    name: "ParameterLimitError",
    entry: "sumak",
    make: () =>
      new ParameterLimitError({ dialect: "pg", limit: 65535, count: 70000, message: "x" }),
    when: "A statement binds more values than the database accepts, or an `INSERT … VALUES` has more rows than SQL Server's 1000.",
  },
  {
    name: "RawResultNotScopedError",
    entry: "sumak",
    make: () => new RawResultNotScopedError({ plugin: "data-masking", columns: ["email"] }),
    when: "`dataMasking` got the rows of a raw statement with none of its columns among them.",
  },
  {
    name: "ResultDecodeError",
    entry: "sumak",
    make: () => new ResultDecodeError({ codec: "json", reason: "x" }),
    when: "A value a driver returned cannot become the type its column declares.",
  },
  {
    name: "ResultValidationError",
    entry: "sumak",
    make: () => new ResultValidationError({ rowIndex: 0, issues: [{ message: "x" }] }),
    when: "A row does not match the schema of `.validateWith()`.",
  },
  {
    name: "RowScopeError",
    entry: "sumak",
    make: () => new RowScopeError({ plugin: "p", table: "t", reason: "x" }),
    when: "A row-scope plugin cannot filter a listed table in some position.",
  },
  {
    name: "TooManyRowsError",
    entry: "sumak",
    make: () => new TooManyRowsError(2, "select 1"),
    when: "`.one()` got more than one row.",
  },
  {
    name: "TransactionClosedError",
    entry: "sumak",
    make: () => new TransactionClosedError(),
    when: "A transaction-scoped instance is used after its transaction ended.",
  },
  {
    name: "TransactionCloseError",
    entry: "sumak",
    make: () => new TransactionCloseError(),
    when: "`close()` is called on the instance of a transaction or of `db.connection()`.",
  },
  {
    name: "TransactionNotSupportedError",
    entry: "sumak",
    make: () => new TransactionNotSupportedError(),
    when: "`db.transaction()` on a pooled driver without `transaction()`.",
  },
  {
    name: "TransactionRolledBackError",
    entry: "sumak",
    make: () => new TransactionRolledBackError(),
    when: "PostgreSQL answered COMMIT with ROLLBACK. Also the `error` of the event after `trx.rollback()`.",
  },
  {
    name: "UnknownAliasError",
    entry: "sumak",
    make: () => new UnknownAliasError({ alias: "a", inScope: [] }),
    when: "A callback or `selectAll()` names an alias that is not in scope.",
  },
  {
    name: "UnknownColumnError",
    entry: "sumak",
    make: () => new UnknownColumnError({ table: "t", column: "c" }),
    when: "A query reads or writes a column the table or source does not have.",
  },
  {
    name: "UnreachableNodeError",
    entry: "sumak",
    make: () => new UnreachableNodeError({ type: "x" }),
    when: "`assertNever()` reached a node type no switch handles.",
  },
  {
    name: "UnsafeInputError",
    entry: "sumak",
    make: () => new UnsafeInputError("x"),
    when: "An identifier, function name, operator, type name or literal that sumak will not print.",
  },
  {
    name: "UnsupportedCaslOperatorError",
    entry: "sumak",
    make: () => new UnsupportedCaslOperatorError("regex"),
    when: "A CASL rule uses an operator sumak cannot translate.",
  },
  {
    name: "UnsupportedDialectFeatureError",
    entry: "sumak",
    make: () => new UnsupportedDialectFeatureError("pg", "x"),
    when: "The dialect cannot express the statement or option.",
  },
  {
    name: "ValidationError",
    entry: "sumak",
    make: () => new ValidationError({ table: "t", column: "c", value: 1, message: "x" }),
    when: "A `validators()` predicate rejected a value at compile time.",
  },
  {
    name: "UnsupportedDriverFeatureError",
    entry: "sumak",
    make: () => new UnsupportedDriverFeatureError({ driver: "x", feature: "stream", message: "x" }),
    when: "The driver cannot do what was asked: a transaction, a savepoint, an isolation level, a stream or a statement timeout.",
  },
  {
    name: "QueryTimeoutError",
    entry: "sumak",
    make: () => new QueryTimeoutError({ timeoutMs: 1, scope: "statement" }),
    when: "A statement or a transaction outlived its `timeoutMs`.",
  },
  ...DB_ERRORS.map(([kind, when]): ErrorSample => ({
    name: "DbError",
    entry: "sumak",
    make: () => new DbError({ kind, dialect: "pg", sql: "x", cause: undefined }),
    when,
  })),
  {
    name: "DestructiveMigrationError",
    entry: "sumak/migrate",
    make: () => new DestructiveMigrationError("x"),
    when: "The diff drops data and `allowDestructive` is not set.",
  },
  {
    name: "EnumMigrationError",
    entry: "sumak/migrate",
    make: () => new EnumMigrationError("x"),
    when: "An enum change cannot be planned.",
  },
  {
    name: "CliError",
    entry: "sumak/cli",
    make: () => new CliError("SUMAK_CLI_USAGE", "x"),
    when: "The command line is wrong: an unknown command or flag, a flag without its value.",
  },
  {
    name: "CliError",
    entry: "sumak/cli",
    make: () => new CliError("SUMAK_CLI_CONFIG", "x"),
    when: "The config file cannot be loaded or lacks a required part.",
  },
  {
    name: "CliError",
    entry: "sumak/cli",
    make: () => new CliError("SUMAK_CLI_REFUSED", "x"),
    when: "The command would drop live objects and `--allow-destructive` is not set.",
  },
]

export const ABSTRACT_ERRORS: readonly string[] = [
  "SumakError",
  "SecurityError",
  "UnexpectedRowCountError",
]

export function errorRows(): { code: string; name: string; entry: Entry; when: string }[] {
  return ERROR_SAMPLES.map((s) => ({
    code: s.make().code,
    name: s.name,
    entry: s.entry,
    when: s.when,
  })).sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
}

export function errorTable(): string {
  const head = ["Code", "Class", "Entry", "Thrown when"]
  const body = errorRows().map((r) => [`\`${r.code}\``, `\`${r.name}\``, `\`${r.entry}\``, r.when])
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((row) => row[i]!.length)))
  const line = (cells: readonly string[]): string =>
    `| ${cells.map((cell, i) => cell.padEnd(widths[i]!)).join(" | ")} |`
  return [line(head), line(widths.map((w) => "-".repeat(w))), ...body.map(line)].join("\n")
}

if (process.argv[1]?.endsWith("error-table.ts")) process.stdout.write(`${errorTable()}\n`)
