import { printBodyTrigger } from "../printer/ddl-triggers.ts"
import { syncTriggers } from "../schema/fts5-sync.ts"
import type { Fts5Options } from "../schema/table.ts"
import { sqlTokens, wordAt } from "../utils/sql-text.ts"
import type { SqlToken } from "../utils/sql-text.ts"
import { nameOf, parseTrigger, sameTrigger } from "./triggers.ts"
import type { IntrospectedColumn, IntrospectedTable, IntrospectedTrigger } from "./types.ts"

const SHADOWS = ["_data", "_idx", "_content", "_docsize", "_config"]

interface FoundSearchTable {
  readonly name: string
  readonly columns: readonly string[]
  readonly options: Fts5Options
  /** The options a schema cannot declare. */
  readonly beyond: readonly string[]
}

/** The arguments of `USING fts5(…)`; `undefined` for any other statement. */
function argumentsOf(tokens: readonly SqlToken[]): SqlToken[][] | undefined {
  if (wordAt(tokens, 1) !== "VIRTUAL") return undefined
  const using = tokens.findIndex((_, at) => wordAt(tokens, at) === "USING")
  if (using === -1 || wordAt(tokens, using + 1) !== "FTS5") return undefined
  const out: SqlToken[][] = [[]]
  let depth = 0
  for (let i = using + 2; i < tokens.length; i++) {
    const word = wordAt(tokens, i)
    if (word === "(" && depth++ === 0) continue
    if (word === ")" && --depth === 0) break
    if (word === "," && depth === 1) out.push([])
    else out.at(-1)!.push(tokens[i]!)
  }
  return out.filter((arg) => arg.length > 0)
}

type MutableOptions = { -readonly [K in keyof Fts5Options]: Fts5Options[K] }

function parseSearchTable(name: string, sql: string): FoundSearchTable | undefined {
  const args = argumentsOf(sqlTokens(sql, "sqlite"))
  if (args === undefined) return undefined
  const columns: string[] = []
  const unindexed: string[] = []
  const prefix: number[] = []
  const beyond: string[] = []
  const options: MutableOptions = {}
  for (const arg of args) {
    if (wordAt(arg, 1) !== "=") {
      const column = nameOf(arg[0]!)
      columns.push(column)
      if (wordAt(arg, 1) === "UNINDEXED") unindexed.push(column)
      continue
    }
    const given = arg[2]
    const value =
      given === undefined
        ? ""
        : given.quoted && arg.length === 3
          ? nameOf(given)
          : sql.slice(given.at, arg.at(-1)!.end)
    switch (nameOf(arg[0]!).toLowerCase()) {
      case "content":
        options.content = value
        break
      case "content_rowid":
        options.contentRowid = value
        break
      case "tokenize":
        options.tokenize = value
        break
      case "prefix":
        prefix.push(...(value.match(/\d+/g) ?? []).map(Number))
        break
      case "detail":
        if (value.toLowerCase() !== "full")
          options.detail = value.toLowerCase() as "column" | "none"
        break
      case "columnsize":
        if (value === "0") options.columnsize = false
        break
      default:
        beyond.push(sql.slice(arg[0]!.at, arg.at(-1)!.end))
    }
  }
  return {
    name,
    columns,
    options: {
      ...options,
      ...(unindexed.length > 0 ? { unindexed } : {}),
      ...(prefix.length > 0 ? { prefix } : {}),
    },
    beyond,
  }
}

/** The FTS5 tables among the tables of `sqlite_master`, and the names SQLite keeps their data under. */
export function findSearchTables(
  tables: readonly { readonly name: string; readonly sql: string | null }[],
): { readonly found: FoundSearchTable[]; readonly shadows: ReadonlySet<string> } {
  const found = tables.flatMap(({ name, sql }) => {
    const table = sql === null ? undefined : parseSearchTable(name, sql)
    return table === undefined ? [] : [table]
  })
  return {
    found,
    shadows: new Set(found.flatMap(({ name }) => SHADOWS.map((suffix) => name + suffix))),
  }
}

const ROWID = /^(?:rowid|oid|_rowid_)$/i

/**
 * The FTS5 tables as an introspection lists them, with the types of the table each one indexes. One
 * the schema cannot declare is left out, and `warnings` says so.
 */
export function introspectSearchTables(
  found: readonly FoundSearchTable[],
  plain: readonly IntrospectedTable[],
  warnings: string[],
): IntrospectedTable[] {
  const named = <T extends { readonly name: string }>(list: readonly T[], name: string) =>
    list.find((o) => o.name.toLowerCase() === name.toLowerCase())
  return found.flatMap(({ name, columns, options, beyond }): IntrospectedTable[] => {
    const label = `FTS5 table "${name}"`
    const leftOut = (reason: string): IntrospectedTable[] => {
      warnings.push(`${label} is left out: ${reason}`)
      return []
    }
    if (options.content === "") return leftOut("it is contentless, so its columns return NULL")
    for (const option of beyond) warnings.push(`${label}: ${option} is left out`)
    if (options.content === undefined) {
      return [{ name, columns: columns.map((c) => columnOf(c)), fts5: options }]
    }
    const content = named(plain, options.content)
    if (content === undefined) {
      return leftOut(`its content "${options.content}" is not a table of the database`)
    }
    const own: IntrospectedColumn[] = []
    for (const column of columns) {
      const source = named(content.columns, column)
      if (source === undefined) return leftOut(`"${content.name}" has no column "${column}"`)
      own.push(columnOf(column, source))
    }
    const key = options.contentRowid ?? "rowid"
    const contentRowid =
      named(content.columns, key) ??
      (ROWID.test(key)
        ? content.columns.find((c) => c.isPrimaryKey && c.dataType === "serial")
        : undefined)
    if (contentRowid === undefined) {
      return leftOut(`the rowid of "${content.name}" is not one of its columns`)
    }
    return [
      {
        name,
        columns: own,
        fts5: { ...options, content: content.name, contentRowid: contentRowid.name },
      },
    ]
  })
}

function columnOf(name: string, source?: IntrospectedColumn): IntrospectedColumn {
  if (source === undefined) {
    return { name, dataType: "text", nullable: true, isPrimaryKey: false, isUnique: false }
  }
  return {
    name,
    dataType: source.dataType === "serial" ? "integer" : source.dataType,
    ...(source.typeArgs === undefined ? {} : { typeArgs: source.typeArgs }),
    ...(source.customType === undefined ? {} : { customType: source.customType }),
    nullable: source.nullable,
    isPrimaryKey: false,
    isUnique: false,
  }
}

/**
 * Takes the triggers `fts5()` creates itself out of `triggers`. A table that lacks one of them, or has
 * one that does something else, gets `sync: false` and keeps the triggers it has.
 */
export function takeSyncTriggers(
  tables: readonly IntrospectedTable[],
  triggers: readonly IntrospectedTrigger[],
): { readonly tables: IntrospectedTable[]; readonly triggers: IntrospectedTrigger[] } {
  const taken = new Set<IntrospectedTrigger>()
  const next = tables.map((table): IntrospectedTable => {
    if (table.fts5?.content === undefined) return table
    const wanted = syncTriggers(table.name, {
      columns: Object.fromEntries(table.columns.map((c) => [c.name, c])),
      fts5: table.fts5,
    })
    const own = wanted.flatMap((node) => {
      const printed = parseTrigger(
        printBodyTrigger(node, "sqlite", "sqlite", (e) => (e.type === "raw" ? e.sql : "")),
        "sqlite",
      )!
      return triggers.filter(
        (t) =>
          t.name === node.name &&
          t.table === node.table &&
          sameTrigger(asParsed(t), printed, "sqlite"),
      )
    })
    if (own.length < wanted.length) return { ...table, fts5: { ...table.fts5, sync: false } }
    for (const trigger of own) taken.add(trigger)
    return table
  })
  return { tables: next, triggers: triggers.filter((t) => !taken.has(t)) }
}

const asParsed = (t: IntrospectedTrigger): Parameters<typeof sameTrigger>[0] => ({
  timing: t.timing,
  events: t.events.filter((e) => e !== "TRUNCATE"),
  ...(t.updateOf === undefined ? {} : { updateOf: t.updateOf }),
  ...(t.when === undefined ? {} : { when: t.when }),
  body: t.body ?? "",
  options: [],
})
