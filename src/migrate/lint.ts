import type {
  AlterTableAction,
  ColumnDefinitionNode,
  CreateIndexNode,
  DDLNode,
  TableConstraintNode,
} from "../ast/ddl-nodes.ts"
import type { DialectLike } from "../dialect/types.ts"
import type { SQLDialect } from "../types.ts"
import { keyOf, planChanges } from "./plan-changes.ts"
import type { PlanChange } from "./plan-changes.ts"
import { pairRenames } from "./renames.ts"
import type { MigrationPlan } from "./runner.ts"

export type FindingCode =
  | "set-not-null"
  | "narrow-type"
  | "table-rewrite"
  | "index-not-concurrent"
  | "fk-not-valid"
  | "check-not-valid"
  | "add-unique"
  | "rename-candidate"
  | "drop-index"

/** What {@link lintPlan} says about one step. */
export interface Finding {
  readonly code: FindingCode
  readonly severity: "warning" | "info"
  /** Zero-based position in `plan.steps`. */
  readonly step: number
  /** The table as a schema keys it: `"users"` or `"auth.users"`. */
  readonly table: string
  readonly column?: string
  readonly message: string
  /** How to make the change without the risk. */
  readonly safe: string
}

const BLOCKING: ReadonlySet<FindingCode> = new Set([
  "set-not-null",
  "table-rewrite",
  "index-not-concurrent",
  "fk-not-valid",
  "check-not-valid",
  "add-unique",
])

/** Whether the step of a finding makes the other sessions wait. @internal */
export function isBlocking(finding: Finding, node: DDLNode | undefined): boolean {
  const concurrent = node?.type === "create_index" && node.concurrently === true
  return BLOCKING.has(finding.code) && !concurrent
}

/**
 * The steps of a plan that make other sessions wait, can fail on the rows that exist, or can lose
 * data. It reads the plan only, never the database. A table the plan creates has no findings.
 *
 * ```ts
 * import { lintPlan, planMigration } from "sumak/migrate"
 *
 * const plan = planMigration(db, before, after)
 * for (const f of lintPlan(plan, { dialect: db.dialect })) {
 *   console.warn(`${f.code}: ${f.message}. Safer: ${f.safe}`)
 * }
 * ```
 */
export function lintPlan(
  plan: Pick<MigrationPlan, "nodes">,
  options: { readonly dialect: DialectLike },
): Finding[] {
  const dialect = typeof options.dialect === "string" ? options.dialect : options.dialect.name
  const changes = planChanges(plan.nodes, dialect)
  const added = new Set(
    changes.flatMap(({ table, change }) =>
      "kind" in change && change.kind === "add_column"
        ? [`${keyOf(table)}.${change.column.name}`]
        : [],
    ),
  )
  const findings = changes.flatMap((c) => findingsOf(c, dialect, added))
  return [...findings, ...renameFindings(changes)].sort((a, b) => a.step - b.step)
}

type Found = Pick<Finding, "code" | "message" | "safe"> &
  Partial<Pick<Finding, "column" | "severity">>

function findingsOf(
  { step, table, change }: PlanChange,
  dialect: SQLDialect,
  added: ReadonlySet<string>,
): Finding[] {
  const key = keyOf(table)
  const found = (): Found[] => {
    if ("kind" in change) return actionFindings(key, change, dialect, added)
    switch (change.type) {
      case "create_index":
        return indexFindings(key, change, dialect)
      case "drop_index":
        if (change.recreated) return []
        return [
          {
            code: "drop-index",
            severity: "info",
            message: `drops the index ${change.name} of ${key}; the queries that use it become slower`,
            safe:
              dialect === "pg"
                ? "check that no query needs it; concurrentIndexes: true drops it while writes go on"
                : "check that no query needs it",
          },
        ]
      case "rebuild_copy":
        return [
          {
            code: "table-rewrite",
            message: `rebuilds ${key}: every row is copied while no other connection can write`,
            safe: "run it when nothing writes to the database",
          },
        ]
    }
  }
  return found().map(({ code, severity = "warning", column, message, safe }) => ({
    code,
    severity,
    step,
    table: key,
    ...(column === undefined ? {} : { column }),
    message,
    safe,
  }))
}

const QUIET = "run it when nothing writes to the table"

function indexFindings(key: string, index: CreateIndexNode, dialect: SQLDialect): Found[] {
  const out: Found[] = []
  if (dialect === "pg" && !index.concurrently) {
    out.push({
      code: "index-not-concurrent",
      message: `${index.onView ? "a refresh of" : "writes to"} ${key} ${index.onView ? "waits" : "wait"} until the index ${index.name} is built`,
      safe: "concurrentIndexes: true, or concurrently: true on the index; a partitioned table needs the index on each partition first",
    })
  }
  if (index.unique) {
    const finding = uniqueFinding(key, `the unique index ${index.name}`, dialect)
    out.push(
      index.onView
        ? {
            ...finding,
            message: `the unique index ${index.name} on ${key} fails if the rows have duplicates, and so does a later refresh`,
            safe: "make the query of the view return each key once",
          }
        : finding,
    )
  }
  return out
}

function uniqueFinding(key: string, what: string, dialect: SQLDialect, column?: string): Found {
  return {
    code: "add-unique",
    ...(column === undefined ? {} : { column }),
    message: `${what} on ${key} fails if the rows have duplicates, and writes wait while it is built`,
    safe:
      dialect === "pg"
        ? "remove the duplicates first; a unique index with concurrently: true is built while writes go on"
        : `remove the duplicates first, and ${QUIET}`,
  }
}

const foreignKeyFinding = (key: string, column: string | undefined): Found => ({
  code: "fk-not-valid",
  ...(column === undefined ? {} : { column }),
  message: `the foreign key checks every row of ${key} while writes to both tables wait`,
  safe: "safe: true adds it NOT VALID and validates it in a second step; not on a partitioned table",
})

const checkFinding = (key: string, column?: string): Found => ({
  code: "check-not-valid",
  ...(column === undefined ? {} : { column }),
  message: `the CHECK reads every row of ${key} while reads and writes wait`,
  safe: "safe: true adds it NOT VALID and validates it in a second step",
})

const mysqlForeignKey = (key: string, column: string | undefined): Found => ({
  code: "table-rewrite",
  ...(column === undefined ? {} : { column }),
  message: `the foreign key makes the database copy ${key} while writes wait`,
  safe: `${QUIET}, or add it with foreign_key_checks = 0 after checking the rows yourself`,
})

function actionFindings(
  key: string,
  action: AlterTableAction,
  dialect: SQLDialect,
  added: ReadonlySet<string>,
): Found[] {
  switch (action.kind) {
    case "add_column":
      return columnFindings(key, action.column, dialect)
    case "add_constraint":
      return constraintFindings(key, action.constraint, dialect)
    case "alter_column": {
      const { column, set } = action
      if (set.type === "set_not_null") {
        if (set.proven || added.has(`${key}.${column}`)) return []
        return [
          {
            code: "set-not-null",
            column,
            message: `making ${key}.${column} NOT NULL reads every row while the table is locked, and fails on a NULL`,
            safe:
              dialect === "pg"
                ? "fill the NULLs first; safe: true proves it with a NOT VALID check that is validated while writes go on"
                : `fill the NULLs first, and ${QUIET}`,
          },
        ]
      }
      if (set.type !== "set_data_type") return []
      const out: Found[] = []
      if (set.narrowing) {
        out.push({
          code: "narrow-type",
          column,
          message: `${key}.${column} gets the smaller type ${set.dataType}; a value that does not fit fails or is cut`,
          safe: "check that every value fits, or add a column of the new type and copy the values",
        })
      }
      if (dialect !== "sqlite" && set.recollates === "only") {
        out.push({
          code: "table-rewrite",
          column,
          message: `the new collation of ${key}.${column} makes the database build its indexes again${dialect === "mysql" ? " and rewrite the table" : ""} while it is locked; a unique index fails when two values become equal`,
          safe: `check that no two values become equal, and ${QUIET}`,
        })
      } else if (dialect !== "sqlite" && !set.widening) {
        out.push({
          code: "table-rewrite",
          column,
          message: `the new type of ${key}.${column} makes the database rewrite the table while it is locked`,
          safe: `add a column of the new type, fill it in batches and drop the old one, or ${QUIET}`,
        })
      }
      return out
    }
    default:
      return []
  }
}

function constraintFindings(key: string, c: TableConstraintNode, dialect: SQLDialect): Found[] {
  const column = "columns" in c && c.columns.length === 1 ? c.columns[0] : undefined
  switch (c.type) {
    case "pk_constraint":
      return [uniqueFinding(key, "the primary key", dialect, column)]
    case "unique_constraint": {
      const what =
        c.name === undefined ? "the unique constraint" : `the unique constraint ${c.name}`
      return [uniqueFinding(key, what, dialect, column)]
    }
    case "fk_constraint":
      if (dialect === "mysql") return [mysqlForeignKey(key, column)]
      return dialect === "pg" && !c.notValid ? [foreignKeyFinding(key, column)] : []
    case "check_constraint":
      return dialect === "pg" && !c.notValid ? [checkFinding(key)] : []
    case "exclude_constraint":
      return []
  }
}

function columnFindings(key: string, c: ColumnDefinitionNode, dialect: SQLDialect): Found[] {
  const out: Found[] = []
  const column = c.name
  const name = `${key}.${column}`
  if (dialect === "pg") {
    if (c.generatedAs?.stored) {
      out.push({
        code: "table-rewrite",
        column,
        message: `the stored generated column ${name} makes the database rewrite the table while it is locked`,
        safe: `add a plain column and fill it in batches, or ${QUIET}`,
      })
    } else if (
      c.identity !== undefined ||
      c.autoIncrement === true ||
      /serial$/i.test(c.dataType) ||
      (c.defaultTo !== undefined && callsFunction(c.defaultTo))
    ) {
      out.push({
        code: "table-rewrite",
        column,
        message: `the default of ${name} is computed for each row, so the database rewrites the table while it is locked`,
        safe: "add the column without the default, set the default in a later migration and fill the rows in batches",
      })
    }
    if (c.check !== undefined || (c.oneOf !== undefined && c.enumName === undefined)) {
      out.push(checkFinding(key, column))
    }
    // Without a default the new column is NULL in every row, and there is nothing to check.
    if (c.references !== undefined && c.defaultTo !== undefined) {
      out.push(foreignKeyFinding(key, column))
    }
  }
  if (dialect === "mysql" && c.references !== undefined) out.push(mysqlForeignKey(key, column))
  if (c.unique || c.primaryKey) {
    out.push(
      uniqueFinding(
        key,
        c.primaryKey ? "the primary key" : "the unique constraint",
        dialect,
        column,
      ),
    )
  }
  return out
}

/** The value of these is the same for the whole statement, so PostgreSQL stores it once. */
const STABLE = new Set([
  "now",
  "current_date",
  "current_time",
  "current_timestamp",
  "localtime",
  "localtimestamp",
  "cast",
])

/** Whether a default calls a function that can give each row another value. */
function callsFunction(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false
  if (Array.isArray(value)) return value.some(callsFunction)
  const node = value as Record<string, unknown>
  if (node.type === "literal") return false
  if (node.type === "function_call" && !STABLE.has(String(node.name).toLowerCase())) return true
  if (node.type === "raw" && typeof node.sql === "string" && rawCalls(node.sql)) return true
  return Object.values(node).some(callsFunction)
}

function rawCalls(text: string): boolean {
  const plain = text
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/::\s*[\w. ]+?\s*\([\d\s,]*\)/g, "")
    .replace(/\bas\s+[\w ]+?\s*\([\d\s,]*\)/gi, "as t")
  for (const [, name] of plain.matchAll(/([\w".]+)\s*\(/g)) {
    if (!STABLE.has(name!.toLowerCase())) return true
  }
  return false
}

/** A dropped column next to an added one of the same type can be a rename the plan was not told of. */
function renameFindings(changes: readonly PlanChange[]): Finding[] {
  const byTable = new Map<string, { step: number; column: string; candidates: string[] }[]>()
  for (const { step, table, change } of changes) {
    if (!("kind" in change) || change.kind !== "drop_column") continue
    if (change.renameCandidates === undefined) continue
    const key = keyOf(table)
    if (!byTable.has(key)) byTable.set(key, [])
    byTable.get(key)!.push({ step, column: change.column, candidates: change.renameCandidates })
  }
  const out: Finding[] = []
  for (const [table, drops] of byTable) {
    const { pairs, rest, added } = pairRenames(drops)
    for (const { step, column, candidates } of pairs) {
      const to = candidates[0]!
      out.push({
        code: "rename-candidate",
        severity: "warning",
        step,
        table,
        column,
        message: `possible rename ${table}.${column} -> ${table}.${to}; the plan drops the values`,
        safe: `renames: { columns: { "${table}.${column}": "${to}" } } keeps them`,
      })
    }
    if (rest.length === 0) continue
    out.push({
      code: "rename-candidate",
      severity: "warning",
      step: rest[0]!.step,
      table,
      message: `ambiguous rename in ${table}: dropped ${rest.map((d) => d.column).join(", ")}; added ${added.join(", ")}`,
      safe: `renames: { columns: { "${table}.${rest[0]!.column}": "<new name>" } } for each column that is one`,
    })
  }
  return out
}
