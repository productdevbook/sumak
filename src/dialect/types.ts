import type { Printer } from "../printer/types.ts"
import type { SQLDialect } from "../types.ts"

export interface Dialect<D extends SQLDialect = SQLDialect> {
  name: D
  createPrinter(): Printer
}
