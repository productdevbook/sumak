import { createSelectNode } from "../ast/nodes.ts"
import type { DeleteNode, InsertNode, RawNode, UpdateNode } from "../ast/nodes.ts"
import type { Dialect } from "../dialect/types.ts"
import { UnsupportedDialectFeatureError } from "../errors.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import { BasePrinter } from "./base.ts"
import { LIMITED_ROWS, conjunction, isLimited, limitedKey, movedJoins } from "./dml-sources.ts"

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
    if (!isLimited(node, node.from, "pg")) return super.printUpdate(node)
    const { ctes, where } = this.printLimitedRows(node)
    return `${ctes} ${super.printUpdate({ ...node, ctes: [], orderBy: undefined, limit: undefined, where })}`
  }

  /** PostgreSQL has no `DELETE … JOIN`: a joined table goes to USING and its ON to the predicate. */
  protected override printDelete(node: DeleteNode): string {
    if (isLimited(node, node.using, "pg")) {
      const { ctes, where } = this.printLimitedRows(node)
      return `${ctes} ${super.printDelete({ ...node, ctes: [], orderBy: undefined, limit: undefined, where })}`
    }
    if (node.joins.length === 0) return super.printDelete(node)
    const { first, rest, on } = movedJoins(node, "pg")
    return super.printDelete({
      ...node,
      using: first,
      joins: rest,
      where: conjunction(on, node.where),
    })
  }

  /**
   * The rows of a limited UPDATE or DELETE. The lock makes two sessions take different rows, and
   * MATERIALIZED makes the LIMIT run once.
   */
  private printLimitedRows(node: UpdateNode | DeleteNode): { ctes: string; where: RawNode } {
    const key = limitedKey(node, "pg")
    const own = node.ctes.length > 0 ? `${this.printCTEs(node.ctes)},` : "WITH"
    const rows = this.printSelect({
      ...createSelectNode(),
      columns: key.map((column) => ({ type: "column_ref", column })),
      from: node.table,
      where: node.where,
      orderBy: [...(node.orderBy ?? [])],
      limit: node.limit,
      lock: { mode: "UPDATE" },
    })
    const columns = key.map((c) => quoteIdentifier(c, this.dialect)).join(", ")
    const name = quoteIdentifier(LIMITED_ROWS, this.dialect)
    return {
      ctes: `${own} ${name} AS MATERIALIZED (${rows})`,
      where: { type: "raw", sql: `(${columns}) IN (SELECT ${columns} FROM ${name})`, params: [] },
    }
  }
}
