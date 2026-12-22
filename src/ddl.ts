// DDL builders, DDL node types and the functions that compile them for a sumak() instance.
// Kept out of the main entry so importing "sumak" does not bundle them.

export { compileDDL, ddl, generateDDL } from "./builder/ddl/db.ts"
export type { DdlDb } from "./builder/ddl/db.ts"
export { SchemaBuilder } from "./builder/ddl/schema-builder.ts"
export { CreateTableBuilder } from "./builder/ddl/create-table.ts"
export { AlterTableBuilder } from "./builder/ddl/alter-table.ts"
export { CreateIndexBuilder } from "./builder/ddl/create-index.ts"
export { DropIndexBuilder, DropTableBuilder } from "./builder/ddl/drop.ts"
export type {
  AlterPolicyNode,
  AlterSequenceNode,
  AlterTypeAddValueNode,
  AlterTypeRenameNode,
  AlterTypeRenameValueNode,
  AnalyzeNode,
  CommentNode,
  CopyNode,
  CopyOptions,
  CreateDomainNode,
  CreateExtensionNode,
  CreateFunctionNode,
  CreatePolicyNode,
  CreateSchemaNode,
  CreateSequenceNode,
  CreateTriggerNode,
  CreateTypeEnumNode,
  CreateViewNode,
  CreateVirtualTableNode,
  DDLNode,
  DropDomainNode,
  DropExtensionNode,
  DropFunctionNode,
  DropPolicyNode,
  DropSchemaNode,
  DropSequenceNode,
  DropTriggerNode,
  DropTypeNode,
  DropViewNode,
  FillVirtualTableNode,
  FunctionArg,
  ListenNode,
  LockTableNode,
  NotifyNode,
  PartitionBoundNode,
  PartitionBoundValue,
  PartitionKeyNode,
  RefreshMaterializedViewNode,
  ReindexNode,
  TruncateTableNode,
  UnlistenNode,
  VacuumNode,
} from "./ast/ddl-nodes.ts"

export { CreateViewBuilder, RefreshMaterializedViewBuilder } from "./builder/ddl/create-view.ts"
export { DropViewBuilder } from "./builder/ddl/drop.ts"
export {
  CreateSequenceBuilder,
  createSequence,
  DropSequenceBuilder,
  dropSequence,
} from "./builder/ddl/create-sequence.ts"
export { AlterSequenceBuilder, alterSequence } from "./builder/ddl/alter-sequence.ts"
export { TruncateBuilder, truncate, type TruncateTableArg } from "./builder/ddl/truncate.ts"
export {
  AnalyzeBuilder,
  analyze,
  ReindexBuilder,
  reindex,
  VacuumBuilder,
  vacuum,
} from "./builder/ddl/maintenance.ts"
export {
  AlterPolicyBuilder,
  alterPolicy,
  CreatePolicyBuilder,
  createPolicy,
  DropPolicyBuilder,
  dropPolicy,
} from "./builder/ddl/policy.ts"
export { CreateExtensionBuilder, DropExtensionBuilder } from "./builder/ddl/extension.ts"
export {
  AlterTypeAddValueBuilder,
  alterTypeAddValue,
  AlterTypeRenameBuilder,
  alterTypeRename,
  AlterTypeRenameValueBuilder,
  alterTypeRenameValue,
  CreateDomainBuilder,
  createDomain,
  CreateTypeEnumBuilder,
  createTypeEnum,
  DropDomainBuilder,
  dropDomain,
  DropTypeBuilder,
  dropType,
} from "./builder/ddl/custom-types.ts"
export { LockTableBuilder, type LockMode, lockTable } from "./builder/ddl/lock-table.ts"
export { CopyFromBuilder, CopyToBuilder, copyFrom, copyTo } from "./builder/ddl/copy.ts"
export {
  ListenBuilder,
  listen,
  NotifyBuilder,
  notify,
  UnlistenBuilder,
  unlisten,
} from "./builder/ddl/pubsub.ts"
export {
  arg,
  CreateFunctionBuilder,
  createFunction,
  DropFunctionBuilder,
  dropFunction,
} from "./builder/ddl/function.ts"
export type { FunctionArgSpec, SqlToTs, TypedFunction } from "./builder/ddl/function.ts"
export { Block, IfChain, triggerScope } from "./builder/ddl/plpgsql.ts"
export type { Buildable, TriggerScope, Value } from "./builder/ddl/plpgsql.ts"
export {
  CreateTriggerBuilder,
  createTrigger,
  DropTriggerBuilder,
  dropTrigger,
} from "./builder/ddl/trigger.ts"
export type { TriggerBody, TriggerSql } from "./builder/ddl/trigger.ts"
