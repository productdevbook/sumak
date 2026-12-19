import type { ASTNode } from "../ast/nodes.ts"
import type { TransactionOptions } from "../driver/transaction.ts"
import type { Driver, ExecuteResult } from "../driver/types.ts"
import type { CompiledQuery, SQLDialect } from "../types.ts"

/** What the migration runner and the live-schema readers need of a `sumak()` instance. */
export interface MigrationDb {
  dialectName(): SQLDialect
  transactionalDdl(): boolean
  compile(node: ASTNode): CompiledQuery
  driverOrNull(): Driver | undefined
  executeCompiledNoRows(query: CompiledQuery): Promise<ExecuteResult>
  transaction<T>(fn: (tx: MigrationDb) => Promise<T>, opts?: TransactionOptions): Promise<T>
}
