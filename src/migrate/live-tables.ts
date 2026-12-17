import type { ColumnBuilder } from "../schema/column.ts"
import { normalizeKeyDef, normalizeUniqueDef } from "../schema/table.ts"
import type { IndexDef, NormalizedTable, TableConstraints } from "../schema/table.ts"
import { markLive } from "./diff.ts"
import { liveBuilder, mergedColumn, same } from "./live-shared.ts"
import type { LiveColumn, Outcome } from "./live-shared.ts"

export interface LiveConstraint {
  name: string
  kind: "p" | "u" | "f" | "c" | "x"
  def: string
  columns: string[]
  refTable?: string
  refColumns: string[]
}

export interface LiveIndex {
  name: string
  unique: boolean
  method: string
  tail: string
  predicate?: string
  columns: string[]
}

export interface LiveTable {
  name: string
  columns: LiveColumn[]
  constraints: LiveConstraint[]
  indexes: LiveIndex[]
}

export interface Entry {
  kind: LiveConstraint["kind"]
  def: object
  name: string
  userNamed: boolean
}

export function nameConstraints(
  constraints: TableConstraints | undefined,
  nextId: () => string,
): { scratch: TableConstraints | undefined; entries: Entry[] } {
  if (!constraints) return { scratch: undefined, entries: [] }
  const entries: Entry[] = []
  const scratch: MutableConstraints = {}
  if (constraints.primaryKey !== undefined) {
    const k = normalizeKeyDef(constraints.primaryKey)
    const name = k.name ?? nextId()
    scratch.primaryKey = { name, columns: k.columns }
    entries.push({ kind: "p", def: constraints.primaryKey, name, userNamed: k.name !== undefined })
  }
  for (const u of constraints.uniques ?? []) {
    const k = normalizeUniqueDef(u)
    const name = k.name ?? nextId()
    ;(scratch.uniques ??= []).push({
      name,
      columns: k.columns,
      ...(k.nullsNotDistinct ? { nullsNotDistinct: true } : {}),
    })
    entries.push({ kind: "u", def: u, name, userNamed: k.name !== undefined })
  }
  for (const c of constraints.checks ?? []) {
    const name = c.name ?? nextId()
    ;(scratch.checks ??= []).push({ ...c, name })
    entries.push({ kind: "c", def: c, name, userNamed: c.name !== undefined })
  }
  for (const f of constraints.foreignKeys ?? []) {
    const name = f.name ?? nextId()
    ;(scratch.foreignKeys ??= []).push({ ...f, name })
    entries.push({ kind: "f", def: f, name, userNamed: f.name !== undefined })
  }
  for (const x of constraints.excludes ?? []) {
    const name = x.name ?? nextId()
    ;(scratch.excludes ??= []).push({ ...x, name })
    entries.push({ kind: "x", def: x, name, userNamed: x.name !== undefined })
  }
  return { scratch: scratch as TableConstraints, entries }
}

export interface MutableConstraints {
  primaryKey?: unknown
  uniques?: unknown[]
  checks?: unknown[]
  foreignKeys?: unknown[]
  excludes?: unknown[]
}

export function liveConstraintDef(c: LiveConstraint): object {
  switch (c.kind) {
    case "p":
    case "u":
      return markLive({ name: c.name, columns: c.columns })
    case "f":
      return markLive({
        name: c.name,
        columns: c.columns,
        references: { table: c.refTable ?? "", columns: c.refColumns },
      })
    case "c":
      return markLive({ name: c.name, expression: c.def.replace(/^CHECK\s*/i, "") })
    case "x":
      return markLive({ name: c.name, elements: [] })
  }
}

export function addLiveConstraint(into: MutableConstraints, c: LiveConstraint): void {
  const def = liveConstraintDef(c)
  switch (c.kind) {
    case "p":
      into.primaryKey = def
      break
    case "u":
      ;(into.uniques ??= []).push(def)
      break
    case "c":
      ;(into.checks ??= []).push(def)
      break
    case "f":
      ;(into.foreignKeys ??= []).push(def)
      break
    case "x":
      ;(into.excludes ??= []).push(def)
      break
  }
}

export function addEntry(into: MutableConstraints, e: Entry): void {
  switch (e.kind) {
    case "p":
      into.primaryKey = e.def
      break
    case "u":
      ;(into.uniques ??= []).push(e.def)
      break
    case "c":
      ;(into.checks ??= []).push(e.def)
      break
    case "f":
      ;(into.foreignKeys ??= []).push(e.def)
      break
    case "x":
      ;(into.excludes ??= []).push(e.def)
      break
  }
}

const liveIndexDef = (i: LiveIndex): IndexDef =>
  markLive({
    name: i.name,
    columns: i.columns,
    ...(i.unique ? { unique: true } : {}),
    ...(i.method === "btree" ? {} : { using: i.method }),
    ...(i.predicate === undefined ? {} : { where: i.predicate }),
  })

export function mergeTable(
  name: string,
  user: NormalizedTable,
  entries: Entry[],
  live: LiveTable,
  scratch: LiveTable | undefined,
  out: Outcome,
): NormalizedTable {
  const columns: Record<string, ColumnBuilder<any, any, any>> = {}
  for (const [cname, builder] of Object.entries(user.columns)) {
    const lc = live.columns.find((c) => c.name === cname)
    if (!lc) continue
    const sc = scratch?.columns.find((c) => c.name === cname)
    columns[cname] = sc ? mergedColumn(builder, lc, sc) : builder
  }
  for (const lc of live.columns) {
    if (Object.hasOwn(user.columns, lc.name)) continue
    columns[lc.name] = liveBuilder(lc)
    out.removals.push(`column ${name}.${lc.name}`)
  }

  const sCons = new Map((scratch?.constraints ?? []).map((c) => [c.name, c]))
  const tableLevel = new Set(entries.map((e) => e.name))
  const used = new Set<LiveConstraint>()
  const constraints: MutableConstraints = {}
  const pending: Entry[] = []
  for (const e of entries) {
    const sc = sCons.get(e.name)
    const hit = sc
      ? live.constraints.find(
          (l) =>
            !used.has(l) &&
            l.kind === sc.kind &&
            l.def === sc.def &&
            (!e.userNamed || l.name === e.name),
        )
      : undefined
    if (hit) {
      used.add(hit)
      addEntry(constraints, e)
    } else pending.push(e)
  }
  const columnLevel = [...sCons.values()].filter((c) => !tableLevel.has(c.name))
  for (const sc of columnLevel) {
    if (!live.constraints.some((l) => l.kind === sc.kind && l.def === sc.def)) {
      out.warnings.push(
        `${name}: column-level constraint ${sc.name} (${sc.def}) is missing from the live database; ` +
          "column-level constraints are only created with their column, declare it in the table constraints to migrate it",
      )
    }
  }
  for (const l of live.constraints) {
    if (used.has(l)) continue
    if (columnLevel.some((sc) => sc.kind === l.kind && sc.def === l.def)) continue
    addLiveConstraint(constraints, l)
    const at = pending.findIndex((e) => {
      if (e.userNamed) return e.name === l.name
      const sc = sCons.get(e.name)
      return (
        sc !== undefined &&
        sc.kind === l.kind &&
        (l.kind === "p" || l.kind === "c" || same(sc.columns, l.columns))
      )
    })
    if (at === -1) out.removals.push(`constraint ${l.name} on ${name}`)
    else pending.splice(at, 1)
  }

  const indexes: IndexDef[] = []
  for (const idx of user.indexes ?? []) {
    const li = live.indexes.find((i) => i.name === idx.name)
    if (!li) continue
    const si = scratch?.indexes.find((i) => i.name === idx.name)
    indexes.push(si && si.tail === li.tail && si.unique === li.unique ? idx : liveIndexDef(li))
  }
  for (const li of live.indexes) {
    if ((user.indexes ?? []).some((i) => i.name === li.name)) continue
    indexes.push(liveIndexDef(li))
    out.removals.push(`index ${li.name}`)
  }

  return {
    columns,
    ...(Object.keys(constraints).length > 0
      ? { constraints: constraints as TableConstraints }
      : {}),
    indexes,
    ...(user.comment === undefined ? {} : { comment: user.comment }),
  }
}

export function removedTable(name: string, live: LiveTable, out: Outcome): NormalizedTable {
  out.removals.push(`table ${name}`)
  return {
    columns: Object.fromEntries(live.columns.map((c) => [c.name, liveBuilder(c)])),
    indexes: live.indexes.map(liveIndexDef),
  }
}
