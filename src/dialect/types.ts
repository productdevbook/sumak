import type { Printer } from "../printer/types.ts"
import type { SQLDialect } from "../types.ts"

export interface Dialect<D extends SQLDialect = SQLDialect> {
  name: D
  /** True when a failed transaction also undoes the DDL it ran. MySQL commits implicitly on DDL. */
  transactionalDdl: boolean
  createPrinter(): Printer
}
