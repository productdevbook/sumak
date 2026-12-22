import type { BeginNode, SetTransactionNode, TclNode } from "../ast/tcl-nodes.ts"
import {
  TX_COMMIT_CHAIN,
  TX_ISOLATION_INLINE,
  TX_RELEASE_SAVEPOINT,
  TX_ROLLBACK_CHAIN,
  TX_SNAPSHOT_ISOLATION,
} from "../dialect/feature-defs.ts"
import { unsupportedDef, unsupportedForm } from "../dialect/features.ts"
import type { DialectLike } from "../dialect/types.ts"
import type { CompiledQuery, SQLDialect } from "../types.ts"
import { quoteIdentifier } from "../utils/identifier.ts"

const SET_FIRST =
  "Use `tx.setTransaction({ isolation })` before `tx.begin()`, or pass the level to db.transaction()."

/**
 * Prints TCL (BEGIN / COMMIT / ROLLBACK / SAVEPOINT) nodes to dialect-specific SQL.
 * Same pattern as DDLPrinter — no params, no expressions; just keyword SQL.
 *
 * @internal
 */
export class TclPrinter {
  private dialect: SQLDialect
  private info: DialectLike

  constructor(dialect: SQLDialect, info: DialectLike = dialect) {
    this.dialect = dialect
    this.info = info
  }

  print(node: TclNode): CompiledQuery {
    return { sql: this.printNode(node), params: [] }
  }

  private printNode(node: TclNode): string {
    switch (node.type) {
      case "tcl_begin":
        return this.printBegin(node)
      case "tcl_commit":
        if (node.andChain) {
          // `AND CHAIN` is SQL:1999 — supported by PG and MySQL only.
          // SQLite / MSSQL reject it at parse time.
          if (this.dialect === "sqlite" || this.dialect === "mssql") {
            throw unsupportedDef(this.info, TX_COMMIT_CHAIN)
          }
          return "COMMIT AND CHAIN"
        }
        return this.commitKeyword()
      case "tcl_rollback":
        if (node.toSavepoint !== undefined) {
          const name = quoteIdentifier(node.toSavepoint, this.dialect)
          return this.dialect === "mssql"
            ? `ROLLBACK TRANSACTION ${name}`
            : `ROLLBACK TO SAVEPOINT ${name}`
        }
        if (node.andChain) {
          if (this.dialect === "sqlite" || this.dialect === "mssql") {
            throw unsupportedDef(this.info, TX_ROLLBACK_CHAIN)
          }
          return "ROLLBACK AND CHAIN"
        }
        return this.rollbackKeyword()
      case "tcl_savepoint": {
        const name = quoteIdentifier(node.name, this.dialect)
        return this.dialect === "mssql" ? `SAVE TRANSACTION ${name}` : `SAVEPOINT ${name}`
      }
      case "tcl_release_savepoint": {
        if (this.dialect === "mssql") {
          throw unsupportedDef(this.info, TX_RELEASE_SAVEPOINT)
        }
        return `RELEASE SAVEPOINT ${quoteIdentifier(node.name, this.dialect)}`
      }
      case "tcl_set_transaction":
        return this.printSetTransaction(node)
    }
  }

  private printBegin(node: BeginNode): string {
    const parts: string[] = [this.beginKeyword()]

    if (this.dialect === "sqlite" && node.locking) {
      return `BEGIN ${node.locking}`
    }

    if (this.dialect === "pg") {
      if (node.isolation) parts.push(`ISOLATION LEVEL ${node.isolation}`)
      if (node.access) parts.push(node.access)
      if (node.deferrable) parts.push("DEFERRABLE")
      return parts.join(" ")
    }

    if (this.dialect === "mysql") {
      if (node.isolation) {
        throw unsupportedDef(
          this.info,
          TX_ISOLATION_INLINE,
          "START TRANSACTION ISOLATION LEVEL",
          SET_FIRST,
        )
      }
      const options: string[] = []
      if (node.consistentSnapshot) options.push("WITH CONSISTENT SNAPSHOT")
      if (node.access) options.push(node.access)
      return options.length > 0 ? `${parts.join(" ")} ${options.join(", ")}` : parts.join(" ")
    }

    // sqlite / mssql — no inline ISOLATION on BEGIN. Refuse rather than
    // silently drop it; callers who meant a specific isolation level
    // would otherwise ship a broken transaction unaware.
    if (node.isolation) {
      if (this.dialect === "sqlite") {
        throw unsupportedForm(
          this.info,
          "BEGIN ISOLATION LEVEL (a SQLite transaction is always SERIALIZABLE; leave the level out)",
          ["pg"],
        )
      }
      throw unsupportedDef(
        this.info,
        TX_ISOLATION_INLINE,
        "BEGIN TRANSACTION ISOLATION LEVEL",
        SET_FIRST,
      )
    }

    return parts.join(" ")
  }

  private printSetTransaction(node: SetTransactionNode): string {
    // SNAPSHOT is SQL Server only. PG / MySQL / SQLite reject it.
    if (node.isolation === "SNAPSHOT" && this.dialect !== "mssql") {
      throw unsupportedDef(
        this.info,
        TX_SNAPSHOT_ISOLATION,
        undefined,
        "Use READ COMMITTED, REPEATABLE READ or SERIALIZABLE.",
      )
    }
    const parts = ["SET TRANSACTION"]
    if (node.isolation) parts.push(`ISOLATION LEVEL ${node.isolation}`)
    if (node.access) parts.push(node.access)
    return parts.join(" ")
  }

  private beginKeyword(): string {
    switch (this.dialect) {
      case "mysql":
        return "START TRANSACTION"
      case "mssql":
        return "BEGIN TRANSACTION"
      default:
        return "BEGIN"
    }
  }

  private commitKeyword(): string {
    return this.dialect === "mssql" ? "COMMIT TRANSACTION" : "COMMIT"
  }

  private rollbackKeyword(): string {
    return this.dialect === "mssql" ? "ROLLBACK TRANSACTION" : "ROLLBACK"
  }
}
