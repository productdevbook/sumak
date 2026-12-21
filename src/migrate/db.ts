import type { ASTNode } from "../ast/nodes.ts"
import type { DialectLike } from "../dialect/types.ts"
import type { RunContext } from "../driver/execute.ts"
import type { Driver, ExecuteResult, RunOptions, TransactionOptions } from "../driver/types.ts"
import type { CompiledQuery, SQLDialect } from "../types.ts"

/** What the migration runner and the live-schema readers need of a `sumak()` instance. */
export interface MigrationDb {
  dialectName(): SQLDialect
  /** The dialect with its version; without it a plan is made for the oldest supported version. */
  readonly dialect?: DialectLike
  transactionalDdl(): boolean
  compile(node: ASTNode): CompiledQuery
  driverOrNull(): Driver | undefined
  /** @internal */
  runContext?(): RunContext
  executeCompiledNoRows(query: CompiledQuery, opts?: RunOptions): Promise<ExecuteResult>
  transaction<T>(
    fn: (tx: MigrationDb) => Promise<T>,
    opts?: TransactionOptions & RunOptions,
  ): Promise<T>
  connection<T>(
    fn: (conn: MigrationDb) => Promise<T>,
    opts?: { readonly signal?: AbortSignal },
  ): Promise<T>
}
