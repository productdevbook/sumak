import type { DeleteNode, InsertNode, UpdateNode } from "../ast/nodes.ts"
import { assertFeature } from "../dialect/features.ts"
import type { Dialect } from "../dialect/types.ts"
import { UnsupportedDialectFeatureError } from "../errors.ts"
import { BasePrinter } from "./base.ts"

/** @internal */
export class PgPrinter extends BasePrinter {
  constructor(dialect?: Dialect) {
    super("pg", dialect)
  }

  protected override printInsert(node: InsertNode): string {
    if (node.insertMode && node.insertMode !== "INSERT") {
      // `INSERT OR IGNORE / REPLACE / ...` is SQLite-only. Point callers
      // at PG's native upsert path so they don't silently ship invalid SQL.
      throw new UnsupportedDialectFeatureError(
        "pg",
        `${node.insertMode} (SQLite-only — use .onConflict({ columns, do: ... }) on PG)`,
      )
    }
    return super.printInsert(node)
  }

  protected override printUpdate(node: UpdateNode): string {
    if (node.limit || (node.orderBy && node.orderBy.length > 0)) {
      assertFeature(this.info, "UPDATE_ORDER_LIMIT")
    }
    return super.printUpdate(node)
  }

  /**
   * PostgreSQL has no `DELETE … JOIN` — the multi-table form uses
   * `USING`:
   *   `DELETE FROM t USING other WHERE t.id = other.x AND …`
   * The base printer naively emits `JOIN` clauses (as in SELECT), which
   * PG rejects at parse. MySQL and MSSQL got their rewrites in prior
   * audits; PG was left silently broken. Reject with a pointer at
   * `.using(...)`.
   */
  protected override printDelete(node: DeleteNode): string {
    if (node.joins.length > 0) {
      throw new UnsupportedDialectFeatureError(
        "pg",
        "DELETE … JOIN (PG has no JOIN on DELETE — use `.using(other)` and move the ON predicate into WHERE)",
      )
    }
    return super.printDelete(node)
  }
}
