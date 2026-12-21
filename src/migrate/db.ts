import type { ASTNode } from "../ast/nodes.ts"
import type { Driver, ExecuteResult, OnQueryListener, TransactionOptions } from "../driver/types.ts"
import type { CompiledQuery, SQLDialect } from "../types.ts"

/** What the migration runner and the live-schema readers need of a `sumak()` instance. */
export interface MigrationDb {
  dialectName(): SQLDialect
  transactionalDdl(): boolean
  compile(node: ASTNode): CompiledQuery
  driverOrNull(): Driver | undefined
  onQuery?(): OnQueryListener | undefined
  executeCompiledNoRows(query: CompiledQuery): Promise<ExecuteResult>
  transaction<T>(
    fn: (tx: MigrationDb) => Promise<T>,
    opts?: TransactionOptions & { readonly signal?: AbortSignal },
  ): Promise<T>
  connection<T>(
    fn: (conn: MigrationDb) => Promise<T>,
    opts?: { readonly signal?: AbortSignal },
  ): Promise<T>
}
