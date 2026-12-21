import type { DDLNode } from "../ast/ddl-nodes.ts"
import type { TableRefNode } from "../ast/nodes.ts"
import { tableRef } from "../ast/nodes.ts"
import { compileDDL } from "../builder/ddl/db.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import { quoteStringLiteral } from "../utils/security.ts"
import type { MigrationDb } from "./db.ts"
import { isRebuild } from "./run-rebuild.ts"
import type { MigrationPlan } from "./runner.ts"

const GUARD = quoteIdentifier("__sumak_guard", "sqlite")
const SAVEPOINT = quoteIdentifier("__sumak_rebuild", "sqlite")

/**
 * The statements of a plan that rebuilds SQLite tables, for a shell that goes on after an error.
 *
 * The old table is renamed first and dropped under its new name. After the copy, a CHECK that fails
 * with ON CONFLICT ROLLBACK ends the transaction when the rows did not arrive: the old table then
 * has its own name again and the DROP finds nothing. Each rebuild has a savepoint, which begins a
 * transaction when an earlier rollback has ended the outer one.
 */
export function rebuildScript(db: MigrationDb, plan: MigrationPlan): string[] {
  const out = ["PRAGMA foreign_keys = OFF", "BEGIN IMMEDIATE", "PRAGMA legacy_alter_table = ON"]
  let old: TableRefNode | undefined
  plan.nodes.forEach((n, i) => {
    const planned = plan.steps[i]!.sql
    if (isRebuild(n)) {
      old = tableRef(`__sumak_old_${n.rebuildOf}`)
      const rename: DDLNode = {
        type: "alter_table",
        table: tableRef(n.rebuildOf),
        actions: [{ kind: "rename_table", to: old.name }],
      }
      out.push(
        `SAVEPOINT ${SAVEPOINT}`,
        `CREATE TABLE ${GUARD} (ok integer NOT NULL CHECK (ok))`,
        compileDDL(db, rename).sql,
        planned,
      )
    } else if (old !== undefined && n.type === "rebuild_copy") {
      const [from, to] = [old.name, n.to.name].map((name) => quoteIdentifier(name, "sqlite"))
      const guard = `INSERT OR ROLLBACK INTO ${GUARD} SELECT`
      out.push(
        compileDDL(db, { ...n, from: old }).sql,
        `${guard} count(*) FROM sqlite_master WHERE type = 'table' AND name = ${quoteStringLiteral(n.to.name, "sqlite")}`,
        `${guard} (SELECT count(*) FROM ${from}) = (SELECT count(*) FROM ${to})`,
      )
    } else if (old !== undefined && n.type === "rebuild_sequence") {
      out.push(compileDDL(db, { ...n, from: old }).sql)
    } else if (old !== undefined && n.type === "drop_table" && n.rebuild === true) {
      out.push(compileDDL(db, { ...n, table: old }).sql)
    } else if (old !== undefined) {
      out.push(planned, `DROP TABLE ${GUARD}`, `RELEASE ${SAVEPOINT}`)
      old = undefined
    } else out.push(planned)
  })
  out.push(
    "PRAGMA legacy_alter_table = OFF",
    "PRAGMA foreign_key_check",
    "COMMIT",
    "PRAGMA foreign_keys = ON",
  )
  return out
}
