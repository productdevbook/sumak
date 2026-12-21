import * as mssql from "../src/query/functions-mssql.ts"
import * as mysql from "../src/query/functions-mysql.ts"
import * as pg from "../src/query/functions-pg.ts"
import * as sqlite from "../src/query/functions-sqlite.ts"

const ENTRIES = { pg, mysql, sqlite, mssql } as const
const DIALECTS = Object.keys(ENTRIES) as (keyof typeof ENTRIES)[]

export interface FunctionRow {
  readonly name: string
  readonly dialects: readonly (keyof typeof ENTRIES)[]
}

export function functionRows(): FunctionRow[] {
  const names = new Set(DIALECTS.flatMap((dialect) => Object.keys(ENTRIES[dialect])))
  return [...names]
    .filter((name) => /^[a-z]/.test(name))
    .toSorted()
    .map((name) => ({ name, dialects: DIALECTS.filter((dialect) => name in ENTRIES[dialect]) }))
}

export function functionTable(): string {
  const head = ["Function", ...DIALECTS.map((dialect) => `\`sumak/${dialect}\``)]
  const body = functionRows().map((row) => [
    `\`${row.name}\``,
    ...DIALECTS.map((dialect) => (row.dialects.includes(dialect) ? "yes" : "no")),
  ])
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((row) => row[i]!.length)))
  const line = (cells: readonly string[]): string =>
    `| ${cells.map((cell, i) => cell.padEnd(widths[i]!)).join(" | ")} |`
  return [line(head), line(widths.map((w) => "-".repeat(w))), ...body.map(line)].join("\n")
}

if (process.argv[1]?.endsWith("function-table.ts")) process.stdout.write(`${functionTable()}\n`)
