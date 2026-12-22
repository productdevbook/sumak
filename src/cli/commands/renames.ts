import type { SchemaLike } from "../../migrate/diff.ts"
import { likelyRenames, pairRenames } from "../../migrate/renames.ts"
import type { SchemaSnapshot } from "../../migrate/snapshot.ts"
import { quote } from "../../utils/quote.ts"
import type { Flags } from "../args.ts"
import type { Context } from "../context.ts"
import { CliError } from "../errors.ts"
import { saysYes } from "./consent.ts"

/** What the config, the flags and the answers say about renames, in database names. */
export interface Renames {
  readonly columns: Readonly<Record<string, string>>
  readonly tables: Readonly<Record<string, string>>
  /** The columns that are dropped, as `table.column`. */
  readonly dropped: ReadonlySet<string>
}

const usage = (message: string): CliError => new CliError("SUMAK_CLI_USAGE", message)

const listOf = (flags: Flags, name: string): readonly string[] => {
  const value = flags[name]
  return Array.isArray(value) ? value : []
}

const isColumn = (name: string): boolean => /^.+\..+$/s.test(name)

/** The renames of the config and of `--rename`, `--rename-table` and `--no-rename`. */
export function renamesOf({ config }: Pick<Context, "config">, flags: Flags = {}): Renames {
  const { renames } = config.migrate ?? {}
  const merged = (flag: string, start: Readonly<Record<string, string>> | undefined) => {
    const out: Record<string, string> = { ...start }
    for (const entry of listOf(flags, flag)) {
      const at = entry.indexOf("=")
      const [from, to] = [entry.slice(0, at), entry.slice(at + 1)]
      if (at <= 0 || to === "" || (flag === "rename" && !isColumn(from))) {
        const example = flag === "rename" ? "users.fullname=name" : "old=new"
        throw usage(`--${flag} takes ${example}, got "${entry}"`)
      }
      const known = Object.hasOwn(out, from) ? out[from] : undefined
      if (known !== undefined && known !== to) {
        throw usage(`${from} is renamed to ${known} and to ${to}; remove one of them`)
      }
      out[from] = to
    }
    return out
  }
  const columns = merged("rename", renames?.columns)
  const tables = merged("rename-table", renames?.tables)
  const dropped = listOf(flags, "no-rename")
  for (const column of dropped) {
    if (!isColumn(column)) throw usage(`--no-rename takes users.fullname, got ${quote(column)}`)
    if (Object.hasOwn(columns, column)) {
      throw usage(
        `${column} is renamed to ${columns[column]} and named by --no-rename; remove one of them`,
      )
    }
  }
  return { columns, tables, dropped: new Set(dropped) }
}

/** A dropped column next to added ones it could be, which nobody has decided about. */
export interface OpenRenames {
  readonly pairs: readonly { readonly from: string; readonly table: string; readonly to: string }[]
  readonly ambiguous: readonly string[]
}

export function openRenames(
  { desired, dialect }: Pick<Context, "desired" | "dialect">,
  before: SchemaLike | SchemaSnapshot,
  { columns, tables, dropped }: Renames,
): OpenRenames | undefined {
  const found = likelyRenames(before, desired, {
    renames: { columns, tables },
    decided: dropped,
    dialect,
  })
  if (found.length === 0) return undefined
  const pairs: { from: string; table: string; to: string }[] = []
  const ambiguous: string[] = []
  for (const { table, drops } of found) {
    const split = pairRenames(drops)
    for (const { column, candidates } of split.pairs) {
      pairs.push({ from: `${table}.${column}`, table, to: candidates[0]! })
    }
    if (split.rest.length === 0) continue
    const names = split.rest.map((d) => d.column)
    const each = [names.slice(0, -1).join(", "), names.at(-1)!].filter(Boolean).join(" and ")
    ambiguous.push(
      `ambiguous rename in ${table}: dropped ${names.join(", ")}; added ${split.added.join(", ")}; pass --rename or --no-rename for ${each}`,
    )
  }
  return { pairs, ambiguous }
}

export function openLines({ pairs, ambiguous }: OpenRenames): string[] {
  const lines = pairs.map(
    ({ from, table, to }) =>
      `possible rename ${from} -> ${table}.${to}; pass --rename ${from}=${to} or --no-rename ${from}`,
  )
  return [...lines, ...ambiguous]
}

export function refuseOpen(open: OpenRenames): never {
  throw new CliError("SUMAK_CLI_REFUSED", openLines(open).join("\n"))
}

/** Ask a terminal about each pair. What only the user can match, and a pipe, is an error. */
export async function askRenames(
  { io }: Pick<Context, "io">,
  open: OpenRenames,
  renames: Renames,
): Promise<Renames> {
  if (!io.isTTY || open.ambiguous.length > 0) refuseOpen(open)
  const columns = { ...renames.columns }
  const dropped = new Set(renames.dropped)
  for (const { from, table, to } of open.pairs) {
    if (saysYes(await io.prompt(`Is ${from} now ${table}.${to}? [y/N] `))) columns[from] = to
    else dropped.add(from)
  }
  return { ...renames, columns, dropped }
}
