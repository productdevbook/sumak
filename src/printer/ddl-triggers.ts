import type { CreateTriggerNode, DropTriggerNode } from "../ast/ddl-nodes.ts"
import type { ExpressionNode } from "../ast/nodes.ts"
import { unsupportedForm } from "../dialect/features.ts"
import type { DialectLike } from "../dialect/types.ts"
import { versionAtLeast } from "../dialect/version.ts"
import type { Engine } from "../dialect/version.ts"
import { InvalidDdlError } from "../errors.ts"
import { triggerBody } from "../schema/trigger-body.ts"
import type { SQLDialect } from "../types.ts"
import { quoteIdentifier, quoteTableRef } from "../utils/identifier.ts"
import { sqlTokens, wordAt } from "../utils/sql-text.ts"

type Refuse = (condition: boolean, form: string, runsOn: readonly Engine[]) => void

/** From 12.0 MariaDB takes several events and the columns of an UPDATE in one trigger. */
function hasEventLists(info: DialectLike): boolean {
  return (
    typeof info !== "string" && info.engine === "mariadb" && versionAtLeast(info.version, "12.0")
  )
}

function assertForms(node: CreateTriggerNode, dialect: SQLDialect, info: DialectLike): void {
  const refuse: Refuse = (condition, form, runsOn) => {
    if (condition) throw unsupportedForm(info, form, runsOn)
  }
  const isMysql = dialect === "mysql"
  const isMssql = dialect === "mssql"
  const lists = hasEventLists(info)
  refuse(node.events.includes("TRUNCATE"), "a TRUNCATE trigger", ["pg"])
  refuse(node.constraint?.deferrable === true, "a DEFERRABLE trigger", ["pg"])
  refuse(node.timing === "BEFORE" && isMssql, "a BEFORE trigger", [
    "pg",
    "mysql",
    "mariadb",
    "sqlite",
  ])
  refuse(node.timing === "INSTEAD OF" && isMysql, "an INSTEAD OF trigger", [
    "pg",
    "sqlite",
    "mssql",
  ])
  refuse(node.events.length > 1 && !isMssql && !lists, "one trigger for several events", [
    "pg",
    "mssql",
  ])
  refuse(
    (node.updateOf?.length ?? 0) > 0 && dialect !== "sqlite" && !lists,
    "UPDATE OF in a trigger",
    ["pg", "sqlite"],
  )
  refuse(node.when !== undefined && dialect !== "sqlite", "WHEN in a trigger", ["pg", "sqlite"])
  refuse(node.forEach === "STATEMENT" && !isMssql, "FOR EACH STATEMENT", ["pg", "mssql"])
  refuse(
    node.orReplace === true &&
      !isMssql &&
      (typeof info === "string" ? true : info.engine !== "mariadb"),
    "CREATE OR REPLACE TRIGGER",
    ["pg", "mariadb", "mssql"],
  )
}

/** The statement with the `;` that ends it, put before a comment that may follow it. */
function ended(sql: string, dialect: SQLDialect): string | undefined {
  const tokens = sqlTokens(sql, dialect)
  const last = tokens.at(-1)
  if (last === undefined) return undefined
  if (wordAt(tokens, tokens.length - 1) === ";") return sql.trim()
  return `${sql.slice(0, last.end)};${sql.slice(last.end)}`.trim()
}

/** `CREATE TRIGGER` with its statements, for every database but PostgreSQL. */
export function printBodyTrigger(
  node: CreateTriggerNode,
  dialect: Exclude<SQLDialect, "pg">,
  info: DialectLike,
  expression: (node: ExpressionNode) => string,
): string {
  assertForms(node, dialect, info)
  const body = triggerBody(node, info)
  if (body === undefined || body.length === 0) {
    throw new InvalidDdlError(
      `CREATE TRIGGER "${node.name}": ${dialect} runs the statements of the trigger itself; add .body({ ${dialect}: sql\`…\` }).`,
    )
  }
  const statements = body.map((part) => {
    const statement = ended(expression(part), dialect)
    if (statement !== undefined) return statement
    throw new InvalidDdlError(`CREATE TRIGGER "${node.name}": a statement of its body is empty.`)
  })
  const block = ["BEGIN", ...statements, "END"].join("\n")

  const quoted = (name: string): string => quoteIdentifier(name, dialect)
  const name = quoteTableRef(node.name, dialect, node.schema)
  if (dialect === "mssql") {
    const table = quoteTableRef(node.table, dialect, node.schema)
    const create = node.orReplace ? "CREATE OR ALTER TRIGGER" : "CREATE TRIGGER"
    return `${create} ${name} ON ${table} ${node.timing} ${node.events.join(", ")} AS\n${block}`
  }
  const events = node.events.map((event) =>
    event === "UPDATE" && node.updateOf !== undefined && node.updateOf.length > 0
      ? `UPDATE OF ${node.updateOf.map(quoted).join(", ")}`
      : event,
  )
  // SQLite looks for the table in the schema of the trigger, and takes no schema here.
  const table =
    dialect === "sqlite" ? quoted(node.table) : quoteTableRef(node.table, dialect, node.schema)
  const when = node.when === undefined ? "" : ` WHEN (${expression(node.when)})`
  return `${node.orReplace ? "CREATE OR REPLACE" : "CREATE"} TRIGGER ${name} ${node.timing} ${events.join(" OR ")} ON ${table} FOR EACH ROW${when}\n${block}`
}

/** `DROP TRIGGER` without the table, which only PostgreSQL asks for. */
export function printDropBodyTrigger(
  node: DropTriggerNode,
  dialect: SQLDialect,
  info: DialectLike,
): string {
  if (node.cascade) throw unsupportedForm(info, "DROP TRIGGER … CASCADE", ["pg"])
  return `DROP TRIGGER ${node.ifExists ? "IF EXISTS " : ""}${quoteTableRef(node.name, dialect, node.schema)}`
}
