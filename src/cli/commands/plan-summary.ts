import type { DDLNode } from "../../ast/ddl-nodes.ts"
import { runQuery } from "../../driver/execute.ts"
import { namesBefore } from "../../migrate/data-checks.ts"
import { isDestructive, tableRefOf } from "../../migrate/diff.ts"
import { isBlocking } from "../../migrate/lint.ts"
import type { Finding } from "../../migrate/lint.ts"
import { NO_LIMIT } from "../../migrate/lock.ts"
import { keyOf, planChanges } from "../../migrate/plan-changes.ts"
import type { MigrationPlan } from "../../migrate/runner.ts"
import type { Sumak } from "../../sumak.ts"
import type { SQLDialect } from "../../types.ts"
import { quoteIdentifier, quoteTableRef } from "../../utils/identifier.ts"
import { errorText } from "../errors.ts"
import type { Output } from "../output.ts"

/** A table or a column a plan drops, and the rows it has; null when they could not be counted. */
export interface Dropped {
  readonly step: number
  /** `"orders"` or `"users.nickname"`. */
  readonly object: string
  readonly rows: number | null
  /** The rows in which a column is not NULL; absent for a table. */
  readonly filled?: number | null
  /** Why there is no count. */
  readonly unknown?: string
}

/** What is lost by one step: its place in the plan, the table as the database has it, a column. */
interface Target {
  readonly step: number
  readonly object: string
  readonly table: string
  readonly column?: string
}

function targetsOf(nodes: readonly DDLNode[], dialect: SQLDialect): Target[] {
  const before = namesBefore(nodes)
  const tables = nodes.flatMap((n, step): Target[] => {
    if (n.type !== "drop_table" || n.rebuild === true) return []
    const key = keyOf(n.table)
    return [{ step, object: key, table: before.table(key) }]
  })
  const columns = planChanges(nodes, dialect).flatMap(({ step, table, change }): Target[] => {
    if (!("kind" in change) || change.kind !== "drop_column") return []
    const key = keyOf(table)
    return [
      { step, object: `${key}.${change.column}`, table: before.table(key), column: change.column },
    ]
  })
  const copied = nodes.flatMap((n, step): Target[] => {
    if (n.type !== "fill_virtual_table" || n.from === undefined) return []
    const key = keyOf(n.from)
    return (n.left ?? []).map((column) => ({
      step,
      object: `${key}.${column}`,
      table: before.table(key),
      column,
    }))
  })
  return [...tables, ...columns, ...copied].sort((a, b) => a.step - b.step)
}

/** `CASE`, because SQL Server refuses to count an `ntext` column itself. */
function countSql(
  { table, column }: Target,
  dialect: SQLDialect,
  searchPath: string | undefined,
): string {
  const { name, schema = searchPath } = tableRefOf(table)
  const from = quoteTableRef(name, dialect, schema)
  const count = dialect === "mssql" ? "COUNT_BIG" : "COUNT"
  if (column === undefined) return `SELECT ${count}(*) AS total FROM ${from}`
  const quoted = quoteIdentifier(column, dialect)
  return `SELECT ${count}(*) AS total, ${count}(CASE WHEN ${quoted} IS NOT NULL THEN 1 END) AS filled FROM ${from}`
}

/** Count the rows of every table and column the plan drops, before anything of it runs. */
export async function countDropped(
  db: Sumak<any, any>,
  nodes: readonly DDLNode[],
  searchPath: string | undefined,
): Promise<Dropped[]> {
  const dialect = db.dialectName()
  const out: Dropped[] = []
  for (const target of targetsOf(nodes, dialect)) {
    const { step, object, column } = target
    try {
      const sql = countSql(target, dialect, searchPath)
      const query = { sql, params: [] }
      const [row] = await runQuery(db.driver(), query, (r) => r, NO_LIMIT, db.runContext())
      const rows = Number(row?.total)
      out.push({
        step,
        object,
        rows,
        ...(column === undefined ? {} : { filled: Number(row?.filled) }),
      })
    } catch (error) {
      out.push({
        step,
        object,
        rows: null,
        ...(column === undefined ? {} : { filled: null }),
        unknown: errorText(error).split("\n")[0]!,
      })
    }
  }
  return out
}

/** The same digits in every locale. */
const digits = (n: number): string => String(n).replaceAll(/\B(?=(?:\d{3})+$)/g, ",")

const counted = (n: number, word: string): string => `${digits(n)} ${word}${n === 1 ? "" : "s"}`

export function printDropped(out: Output, dropped: readonly Dropped[]): void {
  for (const { object, rows, filled, unknown } of dropped) {
    const what = filled === undefined ? "table" : "column"
    const has =
      rows === null
        ? `row count unknown (${unknown})`
        : `${counted(rows, "row")}${typeof filled === "number" ? `, ${digits(filled)} not null` : ""}`
    out.note(`drop ${what} ${object}: ${has}`)
  }
}

export const destructiveCount = ({ nodes }: Pick<MigrationPlan, "nodes">): number =>
  nodes.filter(isDestructive).length

/** `2 statements: 1 create_table, 1 drop_table; 1 destructive` */
export function summaryOf(plan: Pick<MigrationPlan, "nodes">): string {
  const kinds = new Map<string, number>()
  for (const { type } of plan.nodes) kinds.set(type, (kinds.get(type) ?? 0) + 1)
  const list = [...kinds].map(([kind, n]) => `${n} ${kind}`).join(", ")
  const lost = destructiveCount(plan)
  const tail = lost === 0 ? "" : `; ${lost} destructive`
  return `${counted(plan.nodes.length, "statement")}: ${list}${tail}`
}

/** What stands behind the kind of a step: ` [destructive] [blocking]`. */
export function marksOf(
  { nodes }: Pick<MigrationPlan, "nodes">,
  findings: readonly Finding[],
): (step: number) => string {
  const blocking = new Set(findings.filter((f) => isBlocking(f, nodes[f.step])).map((f) => f.step))
  return (step) =>
    `${isDestructive(nodes[step]!) ? " [destructive]" : ""}${blocking.has(step) ? " [blocking]" : ""}`
}

/** The first line of a statement that is not a comment. */
export const headOf = (sql: string): string => {
  const lines = sql.split("\n").map((line) => line.trim())
  return lines.find((line) => line !== "" && !line.startsWith("--")) ?? ""
}
