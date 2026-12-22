// sumak: the public API. Dialects live in "sumak/pg", "sumak/mysql", "sumak/sqlite" and
// "sumak/mssql"; DDL builders in "sumak/ddl"; migrations in "sumak/migrate"; reading a live
// database in "sumak/introspect".

// ─── Core ──────────────────────────────────────────────────────────────────
export { sumak, Sumak } from "./sumak.ts"
export type { ControlledTransaction, SumakConfig, Transaction } from "./sumak.ts"
export { withReplicas } from "./replicas.ts"
export type { ReadReplica, ReplicatedSumak } from "./replicas.ts"
export type { Capabilities, Dialect, DialectVersion, Engine } from "./dialect/types.ts"
export type { CompiledQuery, ParamType, SQLDialect } from "./types.ts"
export { assertFeature, dialectsForFeature, FEATURES, supportsFeature } from "./dialect/features.ts"
export type { FeatureKey, FeatureName, Supports } from "./dialect/features.ts"

// ─── Schema ────────────────────────────────────────────────────────────────
export {
  bigint,
  bigserial,
  boolean,
  bytea,
  char,
  ColumnBuilder,
  customType,
  date,
  defineSchema,
  defineTable,
  doublePrecision,
  enumType,
  integer,
  interval,
  json,
  jsonb,
  namedEnum,
  numeric,
  real,
  grant,
  role,
  sequence,
  serial,
  smallint,
  text,
  time,
  timestamp,
  timestamptz,
  uuid,
  varchar,
} from "./schema/index.ts"
export type {
  CheckDef,
  Codec,
  ColumnCollation,
  ColumnDef,
  ColumnType,
  Deferrable,
  ExcludeDef,
  ExcludeElementDef,
  ForeignKeyDef,
  FunctionNames,
  Generated,
  GeneratedAlways,
  IndexColumn,
  IndexDef,
  InferInsertModel,
  InferSelectModel,
  InferTable,
  InferUpdateModel,
  InsertType,
  NamedEnum,
  Nullable,
  HashPartition,
  ListPartition,
  PartitionBy,
  PartitionDef,
  PartitionValue,
  PrimaryKeyDef,
  RangePartition,
  Schema,
  SelectType,
  GrantDef,
  Privilege,
  RoleDef,
  RoleOptions,
  SequenceDef,
  SequenceOptions,
  SequenceType,
  TableConstraints,
  TableDefinition,
  TableNames,
  TableOptions,
  UniqueDef,
  UpdateType,
  ViewNames,
} from "./schema/index.ts"

// ─── Expressions (the SQL functions are exported per dialect: "sumak/pg" and the others) ──
export { jsonArrayFrom, jsonObjectFrom } from "./query/json-from.ts"
export { relations } from "./query/relation-filters.ts"
export type { RelationFilter, RelationFilters } from "./query/relation-filters.ts"
export { and, column, exists, expr, not, notExists, or, scalar, val } from "./query/expression.ts"
export type {
  Aliased,
  Expression,
  ExpressionLike,
  OrderTerm,
  RowSource,
} from "./query/expression.ts"
export { sql } from "./query/sql.ts"
export { escapeLike } from "./utils/like.ts"
export { placeholder } from "./builder/compiled.ts"
export type { CompiledQueryFn, PlaceholderMarker } from "./builder/compiled.ts"

// ─── Builders (the types of what the query methods return) ─────────────────
export type { DeleteBuilder } from "./query/delete.ts"
export type { InsertBuilder } from "./query/insert.ts"
export type { MergeBuilder, MergeTarget } from "./query/merge.ts"
export type { RawStatement } from "./query/raw.ts"
export type { CursorPage, CursorPageOptions, OffsetPage, OffsetPageOptions } from "./query/page.ts"
export type { InferRow } from "./query/row-types.ts"
export type { Problem } from "./problem.ts"
export type {
  DerivedTable,
  FromOptions,
  QueryRoot,
  SelectBuilder,
  TableSampleOptions,
} from "./query/select.ts"
export type { RecursiveOptions, WithOptions } from "./query/cte.ts"
export type { MssqlQueryHint, MssqlTableHint, QueryOptions, TableHints } from "./ast/hints.ts"
export type { SchemaRelations } from "./query/with-relations.ts"
export type { Relation } from "./schema/relations.ts"
export { withComputed } from "./schema/computed.ts"
export type { ComputedInput, ComputedOf } from "./schema/computed.ts"
export type { Computed } from "./schema/types.ts"
export type { SoftDeleteBuilder } from "./query/soft-delete.ts"
export type { GraphTable } from "./query/sources.ts"
export type { UpdateBuilder } from "./query/update.ts"
export type { ReadableDb, WritableDb } from "./schema/schema-types.ts"

// ─── Transactions ──────────────────────────────────────────────────────────
export { tx } from "./ns/tx.ts"
export type { BeginOptions, CommitOptions, SetTransactionOptions } from "./ns/tx.ts"
export type { RetryOptions } from "./driver/retry.ts"
export type { TransactionSettings } from "./driver/settings.ts"
export type { TransactionOptions } from "./driver/transaction.ts"

// ─── Plugins and hooks ─────────────────────────────────────────────────────
export {
  audit,
  caslAuthz,
  dataMasking,
  debugLogger,
  defaults,
  multiTenant,
  normalizeStrings,
  optimisticLock,
  queryLimit,
  softDelete,
  subjectType,
  validators,
  withSchema,
} from "./plugin/factories.ts"
export type { CaslAuthzConfig, SubjectTypeConfig } from "./plugin/factories.ts"
export type { DebugLogEntry, DebugLoggerConfig, DebugLogPhase } from "./plugin/debug-logger.ts"
export type { DefaultsConfig, DefaultThunk, TableDefaults } from "./plugin/defaults.ts"
export type {
  NormalizeStringsConfig,
  NormalizeTransform,
  NormalizeTransformSpec,
} from "./plugin/normalize-strings.ts"
export type {
  PluginTargets,
  ResultContext,
  SumakPlugin,
  SumakPluginSetupContext,
} from "./plugin/types.ts"
export type { Validator, ValidatorsConfig } from "./plugin/validators.ts"
export type { HookContext, HookName, SumakHooks } from "./plugin/hooks.ts"
export {
  caslToSumakWhere,
  ForbiddenByCaslError,
  UnsupportedCaslOperatorError,
} from "./casl/where.ts"
export type { AbilityLike } from "./casl/where.ts"
export { ucastToExpressionNode } from "./casl/ucast-to-ast.ts"
export type { UcastCondition } from "./casl/ucast-to-ast.ts"

export type {
  StandardSchemaIssue,
  StandardSchemaOutput,
  StandardSchemaResult,
  StandardSchemaV1,
} from "./schema/standard-schema.ts"

// ─── Pipeline ──────────────────────────────────────────────────────────────
export { createRule } from "./optimize/index.ts"
export type { OptimizeOptions, RewriteRule } from "./optimize/index.ts"
export type { NormalizeOptions } from "./normalize/index.ts"
export type { Printer } from "./printer/types.ts"
export type {
  ASTNode,
  DeleteNode,
  ExplainNode,
  ExpressionNode,
  InsertNode,
  MergeNode,
  SelectNode,
  UpdateNode,
} from "./ast/nodes.ts"
export { QueryFlags } from "./ast/nodes.ts"
export type { TclNode } from "./ast/tcl-nodes.ts"

// ─── Security ──────────────────────────────────────────────────────────────
export { findRawNodes, hasRawNodes, setUnsafeWarnHandler } from "./security.ts"
export type { RawOccurrence, UnsafeUsageEvent, UnsafeUsageHandler } from "./security.ts"

// ─── Errors ────────────────────────────────────────────────────────────────
export {
  AllRowsError,
  ConflictingClausesError,
  ConnectionClosedError,
  ConnectionNotSupportedError,
  CrossTenantJoinError,
  DbError,
  EmptyQueryError,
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
  NestedTransactionOptionsError,
  NoReturningError,
  ParameterLimitError,
  QueryTimeoutError,
  RawResultNotScopedError,
  ResultDecodeError,
  ResultValidationError,
  RowScopeError,
  SecurityError,
  SumakError,
  TransactionClosedError,
  TransactionCloseError,
  TransactionNotSupportedError,
  TransactionRolledBackError,
  UnknownAliasError,
  UnknownColumnError,
  UnreachableNodeError,
  UnsafeInputError,
  UnsupportedDialectFeatureError,
  UnsupportedDriverFeatureError,
  ValidationError,
} from "./errors.ts"
export type { DbErrorKind, SumakErrorCode } from "./errors.ts"

// ─── Driver ────────────────────────────────────────────────────────────────
export type {
  BatchOptions,
  BatchResult,
  BatchStatement,
  Driver,
  DriverCallOptions,
  DriverCapabilities,
  DriverErrorInfo,
  DriverListenOptions,
  DriverPinOptions,
  DriverTransactionOptions,
  ExecuteResult,
  IsolationLevel,
  OnQueryErrorHandler,
  OnQueryListener,
  QueryEndEvent,
  QueryErrorEvent,
  QueryEvent,
  QueryEventKind,
  QueryOperation,
  QueryStartEvent,
  QueryTarget,
  Row,
  RunOptions,
  StreamOptions,
} from "./driver/types.ts"
export { AbortError, isAbortError, withSignal } from "./driver/types.ts"
export type { ChannelListener, ChannelMessage } from "./driver/listen.ts"
export type { OneOptions } from "./driver/execute.ts"
export type { CopyResult } from "./query/copy-into.ts"
export type { InsertManyOptions } from "./query/insert-many.ts"
export type { LogEvent, LogOption } from "./driver/log.ts"
export type { ErrorOptions } from "./driver/wrap-error.ts"
export type { ParamFormat, SafeError } from "./driver/redact.ts"
export {
  MissingDriverError,
  NotFoundError,
  TooManyRowsError,
  UnexpectedRowCountError,
} from "./driver/execute.ts"
