import type { Driver } from "../driver/types.ts"
import type { SQLDialect } from "../types.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import { blockStep, sqlTokens, wordAt } from "../utils/sql-text.ts"
import type { SqlToken } from "../utils/sql-text.ts"
import type { IntrospectedTrigger } from "./types.ts"

type BodyDialect = Exclude<SQLDialect, "pg">

/** What a CREATE TRIGGER text says, without its names. */
export interface ParsedTrigger {
  readonly timing: IntrospectedTrigger["timing"]
  readonly events: readonly ("INSERT" | "UPDATE" | "DELETE")[]
  readonly updateOf?: readonly string[]
  readonly when?: string
  /** The statements, without the `BEGIN … END` around them. */
  readonly body: string
  /** The clauses a schema cannot declare. */
  readonly options: readonly string[]
}

/** The name a token writes, without its quotes. */
export function nameOf({ text, quoted }: SqlToken): string {
  if (!quoted) return text
  const close = text.at(-1)!
  return text.slice(1, -1).replaceAll(close + close, close)
}

/** The text of the tokens without parentheses or a block that hold all of them. */
function inner(
  sql: string,
  tokens: readonly SqlToken[],
  step: (at: number) => number,
): string | undefined {
  let last = tokens.length - 1
  while (wordAt(tokens, last) === ";") last--
  if (last < 1 || step(0) !== 1) return undefined
  let depth = 0
  for (let i = 0; i <= last; i++) {
    depth += step(i)
    if (depth === 0)
      return i === last ? sql.slice(tokens[0]!.end, tokens[last]!.at).trim() : undefined
  }
  return undefined
}

function withoutBlock(sql: string, tokens: readonly SqlToken[], dialect: BodyDialect): string {
  const text = sql.slice(tokens[0]!.at, tokens.at(-1)!.end)
  if (wordAt(tokens, 0) !== "BEGIN") return text
  return inner(sql, tokens, (at) => blockStep(tokens, at, dialect)) ?? text
}

function withoutParentheses(sql: string, tokens: readonly SqlToken[]): string {
  const text = sql.slice(tokens[0]!.at, tokens.at(-1)!.end)
  const step = (at: number): number =>
    wordAt(tokens, at) === "(" ? 1 : wordAt(tokens, at) === ")" ? -1 : 0
  return inner(sql, tokens, step) ?? text
}

const EVENT = /^(?:INSERT|UPDATE|DELETE)$/

/** Reads the text the database keeps of a trigger; `undefined` for one it cannot follow. */
export function parseTrigger(sql: string, dialect: BodyDialect): ParsedTrigger | undefined {
  const tokens = sqlTokens(sql, dialect)
  const word = (at: number): string => wordAt(tokens, at)
  let i = tokens.findIndex((_, at) => word(at) === "TRIGGER") + 1
  if (i === 0) return undefined
  const skipName = (): void => {
    i++
    while (word(i) === ".") i += 2
  }
  if (word(i) === "IF") i += 3
  skipName()

  const options: string[] = []
  if (dialect === "mssql") {
    i++
    skipName()
    const from = i
    while (i < tokens.length && !/^(?:FOR|AFTER|INSTEAD)$/.test(word(i))) i++
    if (i > from) options.push(sql.slice(tokens[from]!.at, tokens[i - 1]!.end))
  }

  let timing: ParsedTrigger["timing"] = dialect === "sqlite" ? "BEFORE" : "AFTER"
  if (word(i) === "INSTEAD") {
    timing = "INSTEAD OF"
    i += 2
  } else if (word(i) === "BEFORE" || word(i) === "AFTER") {
    timing = word(i) as "BEFORE" | "AFTER"
    i++
  } else if (word(i) === "FOR") i++

  const events: ParsedTrigger["events"][number][] = []
  let updateOf: string[] | undefined
  while (EVENT.test(word(i))) {
    events.push(word(i) as (typeof events)[number])
    i++
    if (word(i) === "OF") {
      updateOf = []
      do {
        const column = tokens[i + 1]
        if (column === undefined) return undefined
        updateOf.push(nameOf(column))
        i += 2
      } while (word(i) === ",")
    }
    if (word(i) === "," || word(i) === "OR") i++
  }

  let when: string | undefined
  if (dialect === "mssql") {
    if (word(i) === "WITH") i += 2
    if (word(i) === "NOT") {
      options.push("NOT FOR REPLICATION")
      i += 3
    }
    i++
  } else {
    i++
    skipName()
    if (word(i) === "FOR") i += 3
    if (word(i) === "FOLLOWS" || word(i) === "PRECEDES") i += 2
    if (word(i) === "WHEN") {
      const from = i + 1
      while (i < tokens.length && word(i) !== "BEGIN") i++
      if (i === from) return undefined
      when = withoutParentheses(sql, tokens.slice(from, i))
    }
  }
  if (events.length === 0 || i >= tokens.length) return undefined
  return {
    timing,
    events,
    ...(updateOf === undefined ? {} : { updateOf }),
    ...(when === undefined ? {} : { when }),
    body: withoutBlock(sql, tokens.slice(i), dialect),
    options,
  }
}

/** Words and signs alone: SQLite writes a name in quotes when it renames what it names. */
function signature(sql: string | undefined, dialect: BodyDialect): string[] {
  const tokens = sqlTokens(sql ?? "", dialect)
  while (wordAt(tokens, tokens.length - 1) === ";") tokens.pop()
  return tokens.map((t) => {
    const isName =
      t.quoted && (/^[`[]/.test(t.text) || (t.text.startsWith('"') && dialect !== "mysql"))
    return isName ? nameOf(t) : t.text
  })
}

/** Whether two triggers do the same; spaces, comments and the quotes of names do not count. */
export function sameTrigger(a: ParsedTrigger, b: ParsedTrigger, dialect: BodyDialect): boolean {
  const key = (t: ParsedTrigger): string =>
    JSON.stringify([
      t.timing,
      [...t.events].sort(),
      [...(t.updateOf ?? [])].sort(),
      signature(t.when, dialect),
      signature(t.body, dialect),
    ])
  return key(a) === key(b)
}

export interface FoundTrigger {
  readonly name: string
  readonly table: string
  /** Unset for an encrypted trigger and for a text that is not understood. */
  readonly parsed?: ParsedTrigger
  /** What the database knows of it and a schema cannot declare. */
  readonly beyond: readonly string[]
}

interface Row {
  readonly name: unknown
  readonly tbl: unknown
  readonly def?: unknown
  readonly disabled?: unknown
}

async function rowsOf(
  driver: Driver,
  dialect: BodyDialect,
  namespace: string | undefined,
): Promise<Row[]> {
  if (dialect === "sqlite") {
    return (await driver.query(
      `SELECT tr.name AS name, t.name AS tbl, tr.sql AS def
         FROM sqlite_master tr
         JOIN sqlite_master t ON t.type = 'table' AND t.name = tr.tbl_name COLLATE NOCASE
        WHERE tr.type = 'trigger' ORDER BY tr.rowid`,
      [],
    )) as unknown as Row[]
  }
  if (dialect === "mssql") {
    return (await driver.query(
      `SELECT tr.name AS name, t.name AS tbl, m.definition AS def, tr.is_disabled AS disabled
         FROM sys.triggers tr
         JOIN sys.tables t ON t.object_id = tr.parent_id
         JOIN sys.schemas s ON s.schema_id = t.schema_id
         LEFT JOIN sys.sql_modules m ON m.object_id = tr.object_id
        WHERE s.name = @p0 AND tr.is_ms_shipped = 0
        ORDER BY t.name, tr.name`,
      [namespace ?? "dbo"],
    )) as unknown as Row[]
  }
  const listed = (await driver.query(
    `SELECT trigger_name AS name, event_object_table AS tbl
       FROM information_schema.triggers
      WHERE trigger_schema = ${namespace === undefined ? "DATABASE()" : "?"}
      ORDER BY event_object_table, action_order, trigger_name`,
    namespace === undefined ? [] : [namespace],
  )) as unknown as Row[]
  const rows = new Map(listed.map((r) => [String(r.name), r]))
  const out: Row[] = []
  for (const [name, row] of rows) {
    const [created] = await driver.query(
      `SHOW CREATE TRIGGER ${[namespace, name].flatMap((n) => (n === undefined ? [] : [quoteIdentifier(n, "mysql")])).join(".")}`,
      [],
    )
    out.push({ ...row, def: created?.["SQL Original Statement"] })
  }
  return out
}

/** The triggers on the tables of the database, or of one of its schemas. */
export async function readTriggers(
  driver: Driver,
  dialect: BodyDialect,
  namespace?: string,
): Promise<FoundTrigger[]> {
  return (await rowsOf(driver, dialect, namespace)).map((row) => {
    const parsed = row.def == null ? undefined : parseTrigger(String(row.def), dialect)
    return {
      name: String(row.name),
      table: String(row.tbl),
      ...(parsed === undefined ? {} : { parsed }),
      beyond: [...(parsed?.options ?? []), ...(row.disabled ? ["DISABLE TRIGGER"] : [])],
    }
  })
}

/** The triggers as an introspection lists them; what it leaves out goes to `warnings`. */
export async function introspectTriggers(
  driver: Driver,
  dialect: BodyDialect,
  namespace: string | undefined,
  warnings: string[],
): Promise<IntrospectedTrigger[]> {
  const out: IntrospectedTrigger[] = []
  for (const { name, table, parsed, beyond } of await readTriggers(driver, dialect, namespace)) {
    if (parsed === undefined) {
      warnings.push(
        `trigger "${name}" on "${table}" is left out: its text is encrypted or cannot be read`,
      )
      continue
    }
    for (const clause of beyond) {
      warnings.push(`trigger "${name}" on "${table}": ${clause} is left out`)
    }
    const { options: _options, ...declared } = parsed
    out.push({
      name,
      table,
      ...declared,
      forEach: dialect === "mssql" ? "STATEMENT" : "ROW",
      functionName: "",
    })
  }
  return out
}
