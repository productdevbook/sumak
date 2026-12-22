import type { Deferrable } from "../ast/ddl-nodes.ts"
import { parsePartitionBound } from "../introspect/pg-partitions.ts"
import { oneOfExpression } from "../printer/ddl-types.ts"
import { ColumnBuilder } from "../schema/column.ts"
import type { ColumnDef } from "../schema/column.ts"
import { partitionKey } from "../schema/partitions.ts"
import { splitTableKey } from "../schema/table-key.ts"
import { normalizeKeyDef, normalizeUniqueDef } from "../schema/table.ts"
import type {
  IndexDef,
  NormalizedTable,
  PartitionBy,
  PartitionDef,
  TableConstraints,
} from "../schema/table.ts"
import type { SQLDialect } from "../types.ts"
import { columnConstraintName, notNullCheckName } from "../utils/constraint-name.ts"
import { deferrableClause } from "../utils/deferrable.ts"
import { markLive } from "./constraints.ts"
import { keptDeferral, liveBuilder, mergedColumn, same } from "./live-shared.ts"
import type { LiveColumn, Outcome } from "./live-shared.ts"
import { markInvalidIndex, notePgTable } from "./online.ts"

export interface LiveConstraint {
  name: string
  kind: "p" | "u" | "f" | "c" | "x"
  def: string
  columns: string[]
  refTable?: string
  refColumns: string[]
  /** PostgreSQL: the rows that exist are not checked yet. `def` is without `NOT VALID`. */
  notValid?: boolean
  /** PostgreSQL: set when the constraint is deferrable. `def` is without the clause. */
  deferrable?: Deferrable
}

export interface LiveIndex {
  name: string
  unique: boolean
  method: string
  tail: string
  predicate?: string
  columns: string[]
  /** PostgreSQL: a concurrent build that failed left it. */
  invalid?: boolean
}

export interface LiveTable {
  name: string
  columns: LiveColumn[]
  constraints: LiveConstraint[]
  indexes: LiveIndex[]
  partitioned?: boolean
  partitionKey?: { readonly definition: string; readonly by: PartitionBy }
  /** By the key a table with the name of the partition would have. */
  partitions?: ReadonlyMap<string, string>
  /** The columns the plan renames, under their new names. */
  renamed?: ReadonlySet<string>
}

export function noteRenamed(
  tables: ReadonlyMap<string, LiveTable>,
  renaming: { readonly columns: ReadonlyMap<string, ReadonlyMap<string, string>> },
): void {
  for (const [key, columns] of renaming.columns) {
    const table = tables.get(key)
    if (table !== undefined) table.renamed = new Set(columns.keys())
  }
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
      ...(k.deferrable === undefined ? {} : { deferrable: k.deferrable }),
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
      return markLive({ name: c.name, columns: c.columns })
    case "u":
      return markLive({ name: c.name, columns: c.columns, ...deferrableOf(c) })
    case "f":
      return markLive({
        name: c.name,
        columns: c.columns,
        ...deferrableOf(c),
        references: { table: c.refTable ?? "", columns: c.refColumns },
      })
    case "c":
      return markLive({ name: c.name, expression: c.def.replace(/^CHECK\s*/i, "") })
    case "x":
      return markLive({ name: c.name, elements: [] })
  }
}

const deferrableOf = (c: LiveConstraint): { deferrable?: Deferrable } =>
  c.deferrable === undefined ? {} : { deferrable: c.deferrable }

const constraintOn = (table: string, c: LiveConstraint): string =>
  `constraint "${c.name}" on "${table}"`

/** The schema's own constraint, with the deferral the live one has. */
function withLiveDeferral(table: string, e: Entry, live: LiveConstraint, out: Outcome): Entry {
  const { deferrable: declared } = e.def as { deferrable?: Deferrable }
  const declarable = e.kind === "u" || e.kind === "f"
  const kept = keptDeferral(constraintOn(table, live), live.deferrable, declared, out, declarable)
  return kept === declared ? e : { ...e, def: { ...e.def, name: live.name, deferrable: kept } }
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

/** The live indexes: the schema's own definition where both reads are equal, else what is live. */
export function mergeIndexes(
  user: readonly IndexDef[],
  live: readonly LiveIndex[],
  scratch: readonly LiveIndex[],
  out: Outcome,
): IndexDef[] {
  const indexes: IndexDef[] = []
  for (const idx of user) {
    const li = live.find((i) => i.name === idx.name)
    if (!li) continue
    const si = scratch.find((i) => i.name === idx.name)
    if (li.invalid) {
      indexes.push(markInvalidIndex(liveIndexDef(li)))
      out.warnings.push(`index "${li.name}" is INVALID`)
      continue
    }
    indexes.push(si && si.tail === li.tail && si.unique === li.unique ? idx : liveIndexDef(li))
  }
  for (const li of live) {
    if (user.some((i) => i.name === li.name)) continue
    indexes.push(liveIndexDef(li))
    out.removals.push(`index ${li.name}`)
  }
  return indexes
}

export function mergeTable(
  name: string,
  user: NormalizedTable,
  entries: Entry[],
  live: LiveTable,
  scratch: LiveTable | undefined,
  out: Outcome,
  dialect: SQLDialect = "pg",
): NormalizedTable {
  const sCons = new Map((scratch?.constraints ?? []).map((c) => [c.name, c]))
  const tableLevel = new Set(entries.map((e) => e.name))
  const explained = new Set<LiveConstraint>()
  const constraints: MutableConstraints = {}
  const columns: Record<string, ColumnBuilder<any, any, any>> = {}
  for (const [cname, builder] of Object.entries(user.columns)) {
    const lc = live.columns.find((c) => c.name === cname)
    if (!lc) continue
    const sc = scratch?.columns.find((c) => c.name === cname)
    const merged = sc ? mergedColumn(builder, lc, sc, dialect, { table: name, out }) : builder
    columns[cname] = withoutMissingKeys(
      name,
      cname,
      merged,
      live,
      [...sCons.values()],
      tableLevel,
      explained,
      constraints,
      dialect,
      out,
    )
  }
  for (const lc of live.columns) {
    if (Object.hasOwn(user.columns, lc.name)) continue
    columns[lc.name] = liveBuilder(lc, dialect)
    out.removals.push(`column ${name}.${lc.name}`)
  }

  const listedChecks = new Set(
    dialect === "mysql"
      ? []
      : Object.entries(user.columns)
          .filter(([, b]) => b._def.oneOf !== undefined && !(dialect === "pg" && b._def.enumName))
          .map(([column]) => columnConstraintName(name, column, "check")),
  )
  const used = new Set<LiveConstraint>()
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
      addEntry(constraints, withLiveDeferral(name, e, hit, out))
    } else pending.push(e)
  }
  const columnLevel = [...sCons.values()].filter((c) => !tableLevel.has(c.name))
  for (const sc of columnLevel) {
    if (explained.has(sc)) continue
    if (!live.constraints.some((l) => l.kind === sc.kind && l.def === sc.def)) {
      out.warnings.push(
        `${name}: column-level constraint ${sc.name} (${sc.def}) is missing from the live database; ` +
          "column-level constraints are only created with their column, declare it in the table constraints to migrate it",
      )
    }
  }
  const unvalidated: string[] = []
  const notNullChecks = new Set<string>()
  for (const l of live.constraints) {
    if (used.has(l) || columnLevel.some((sc) => sc.kind === l.kind && sc.def === l.def)) {
      if (l.notValid) unvalidated.push(l.name)
      if (l.kind === "p" && !used.has(l)) {
        keptDeferral(constraintOn(name, l), l.deferrable, undefined, out, false)
      }
      continue
    }
    const proof = dialect === "pg" ? provenColumn(name, l) : undefined
    // A valid one on a column that stays nullable can be the user's own, so dropping it is asked for.
    if (
      proof !== undefined &&
      Object.hasOwn(user.columns, proof) &&
      (l.notValid || user.columns[proof]!._def.isNotNull)
    ) {
      notNullChecks.add(proof)
      continue
    }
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
    const next = at === -1 ? columnKey(user, columnLevel, l) : pending.splice(at, 1)[0]!.def
    if (l.deferrable !== undefined && next !== undefined && !("deferrable" in next)) {
      out.warnings.push(
        `${constraintOn(name, l)} is ${deferrableClause(l.deferrable)}, and the one that replaces it is not, because the schema does not say so`,
      )
    }
    if (at === -1 && !(l.kind === "c" && listedChecks.has(l.name))) {
      out.removals.push(`constraint ${l.name} on ${name}`)
    }
  }

  const indexes = mergeIndexes(user.indexes ?? [], live.indexes, scratch?.indexes ?? [], out)

  const table: NormalizedTable = {
    columns,
    ...(Object.keys(constraints).length > 0
      ? { constraints: constraints as TableConstraints }
      : {}),
    indexes,
    ...(user.comment === undefined ? {} : { comment: user.comment }),
    ...livePartitions(name, user, live, scratch, out),
  }
  if (dialect === "pg") {
    notePgTable(table, {
      partitioned: live.partitioned === true,
      constraintNames: live.constraints.map((c) => c.name),
      unvalidated,
      notNullChecks,
    })
  }
  return table
}

/** What the schema declares on the column itself in place of a live key with another definition. */
function columnKey(
  user: NormalizedTable,
  columnLevel: readonly LiveConstraint[],
  live: LiveConstraint,
): object | undefined {
  if (!columnLevel.some((c) => c.kind === live.kind && same(c.columns, live.columns))) {
    return undefined
  }
  const def = user.columns[live.columns[0]!]?._def
  if (live.kind === "f") return def?.references
  if (live.kind !== "u" || def?.isUnique !== true) return undefined
  return def.uniqueDeferrable === undefined ? {} : { deferrable: def.uniqueDeferrable }
}

/**
 * The partitioning as it stands in the live database, with the definition of the schema where both
 * mean the same. A schema that does not say how a table is partitioned leaves it alone.
 */
function livePartitions(
  name: string,
  user: NormalizedTable,
  live: LiveTable,
  scratch: LiveTable | undefined,
  out: Outcome,
): Pick<NormalizedTable, "partitionBy" | "partitions"> {
  const key = live.partitionKey
  if (key === undefined) return {}
  if (user.partitionBy === undefined) {
    out.warnings.push(
      `table "${name}" is partitioned by ${key.definition}, which the schema does not say; its partitions are not compared`,
    )
    return {}
  }
  const partitionBy =
    scratch?.partitionKey?.definition === key.definition ? user.partitionBy : key.by
  if (user.partitions === undefined) return { partitionBy }
  const declared = new Map(
    Object.entries(user.partitions).map(([own, def]) => [partitionKey(name, own), def]),
  )
  const partitions: Record<string, PartitionDef> = {}
  for (const [own, bound] of live.partitions ?? []) {
    const def = declared.get(own)
    if (def === undefined) out.removals.push(`table ${own}`)
    partitions[own] =
      def !== undefined && scratch?.partitions?.get(own) === bound
        ? def
        : parsePartitionBound(bound)
  }
  return { partitionBy, partitions }
}

/** The column a CHECK proves NOT NULL, when it is the one a `safe` plan adds and drops again. */
function provenColumn(table: string, c: LiveConstraint): string | undefined {
  const column = c.columns[0]
  if (c.kind !== "c" || c.columns.length !== 1 || column === undefined) return undefined
  if (c.name !== notNullCheckName(splitTableKey(table).name, column)) return undefined
  return /^CHECK \(\(\S.* IS NOT NULL\)\)$/i.test(c.def) ? column : undefined
}

const SCRATCH_PREFIX = "__sumak_t_"

/**
 * The column as it stands in the live database. A column-level UNIQUE, REFERENCES or CHECK the
 * live table lacks is taken off, so the diff adds it. One the live table has under another name
 * than the one the schema would give it moves to the table constraints under the live name, so a
 * later drop finds it. `explained` collects the scratch constraints this accounts for.
 */
function withoutMissingKeys(
  table: string,
  column: string,
  builder: ColumnBuilder<any, any, any>,
  live: LiveTable,
  scratch: readonly LiveConstraint[],
  tableLevel: ReadonlySet<string>,
  explained: Set<LiveConstraint>,
  into: MutableConstraints,
  dialect: SQLDialect,
  out: Outcome,
): ColumnBuilder<any, any, any> {
  const def = builder._def
  const own = scratch.filter((s) => !tableLevel.has(s.name))
  const next: Record<string, unknown> = { ...def }
  const resolve = (
    sc: LiveConstraint | undefined,
    wanted: string,
  ): { missing: boolean; liveName?: string; kept?: string; hit?: LiveConstraint } => {
    if (!sc) return { missing: false }
    explained.add(sc)
    const hits = live.constraints.filter((l) => l.kind === sc.kind && l.def === sc.def)
    const hit = hits.find((l) => l.name === wanted) ?? hits[0]
    if (!hit) return { missing: true }
    // The diff leaves the keys of a renamed column alone, whatever their names.
    if (live.renamed?.has(column)) return { missing: false, kept: hit.name, hit }
    return hit.name === wanted
      ? { missing: false, hit }
      : { missing: false, liveName: hit.name, hit }
  }
  const deferral = (
    hit: LiveConstraint | undefined,
    declared: Deferrable | undefined,
  ): Deferrable | undefined =>
    hit === undefined
      ? declared
      : keptDeferral(constraintOn(table, hit), hit.deferrable, declared, out)

  if (def.isUnique) {
    const wanted = columnConstraintName(table, column, "unique")
    const r = resolve(
      own.find((s) => s.kind === "u" && same(s.columns, [column])),
      wanted,
    )
    const deferrable = deferral(r.hit, def.uniqueDeferrable)
    if (deferrable !== undefined) next.uniqueDeferrable = deferrable
    if (r.missing || r.liveName !== undefined) {
      delete next.isUnique
      delete next.uniqueNullsNotDistinct
      delete next.uniqueDeferrable
    }
    if (r.liveName !== undefined) {
      ;(into.uniques ??= []).push({
        name: r.liveName,
        columns: [column],
        ...(def.uniqueNullsNotDistinct ? { nullsNotDistinct: true } : {}),
        ...(deferrable === undefined ? {} : { deferrable }),
      })
    }
  }
  if (def.references) {
    const wanted = columnConstraintName(table, column, "foreign_key")
    const ref = def.references
    const r = resolve(
      own.find((s) => s.kind === "f" && same(s.columns, [column])),
      wanted,
    )
    const deferrable = deferral(r.hit, ref.deferrable)
    if (r.missing || r.liveName !== undefined) delete next.references
    else if (deferrable !== ref.deferrable) next.references = { ...ref, deferrable }
    if (r.liveName !== undefined) {
      ;(into.foreignKeys ??= []).push({
        name: r.liveName,
        columns: [column],
        references: { table: ref.table, columns: [ref.column] },
        ...(ref.onDelete ? { onDelete: ref.onDelete } : {}),
        ...(ref.onUpdate ? { onUpdate: ref.onUpdate } : {}),
        ...(deferrable === undefined ? {} : { deferrable }),
      })
    }
  }
  if (def.check) {
    const generated = columnConstraintName(table, column, "check")
    const check = def.check
    const wanted = check.name ?? generated
    const r = resolve(
      own.find((s) => {
        const name = s.name.replaceAll(SCRATCH_PREFIX, "")
        return s.kind === "c" && (name === wanted || name === generated)
      }),
      wanted,
    )
    if (r.missing || r.liveName !== undefined) delete next.check
    // The rename has to take it off by the name it has.
    else if (r.kept !== undefined && dialect === "mssql") next.check = { ...check, name: r.kept }
    if (r.liveName !== undefined) {
      if (check.name !== undefined) out.removals.push(`constraint ${r.liveName} on ${table}`)
      ;(into.checks ??= []).push({
        name: r.liveName,
        expression: check.node ? { node: check.node } : check.sql,
      })
    }
  }
  if (def.oneOf !== undefined && dialect !== "mysql" && !(dialect === "pg" && def.enumName)) {
    const wanted = columnConstraintName(table, column, "check")
    const r = resolve(
      own.find((s) => s.kind === "c" && s.name.replaceAll(SCRATCH_PREFIX, "") === wanted),
      wanted,
    )
    if (r.missing || r.liveName !== undefined) delete next.oneOf
    else if (r.kept !== undefined && dialect === "mssql" && def.check === undefined) {
      delete next.oneOf
      next.check = { sql: "", name: r.kept, node: oneOfExpression(column, def.oneOf) }
    }
    if (r.liveName !== undefined) {
      ;(into.checks ??= []).push({
        name: r.liveName,
        expression: { node: oneOfExpression(column, def.oneOf) },
      })
    }
  }
  return Object.keys(next).length === Object.keys(def).length &&
    next.check === def.check &&
    next.references === def.references &&
    next.uniqueDeferrable === def.uniqueDeferrable
    ? builder
    : new ColumnBuilder(def.dataType, next as Partial<ColumnDef>)
}

export function removedTable(
  name: string,
  live: LiveTable,
  out: Outcome,
  dialect: SQLDialect = "pg",
): NormalizedTable {
  out.removals.push(`table ${name}`)
  return {
    columns: Object.fromEntries(live.columns.map((c) => [c.name, liveBuilder(c, dialect)])),
    indexes: live.indexes.map(liveIndexDef),
  }
}

/**
 * Both sides of a table without its foreign keys to excluded tables: a warning names each one. One
 * the schema declares too is made equal on both sides, so no step touches it.
 */
export function ignoreExcludedReferences(
  name: string,
  live: LiveTable,
  scratch: LiveTable | undefined,
  entries: readonly Entry[],
  excluded: (table: string) => boolean,
  out: Outcome,
): LiveTable {
  const constraints: LiveConstraint[] = []
  for (const c of live.constraints) {
    if (c.kind !== "f" || c.refTable === undefined || !excluded(c.refTable)) {
      constraints.push(c)
      continue
    }
    out.warnings.push(
      `foreign key "${c.name}" on "${name}" references the excluded table "${c.refTable}"; it is not compared`,
    )
    const own = scratch?.constraints.find((s) => s.kind === "f" && same(s.columns, c.columns))
    if (own === undefined) continue
    const listed = entries.some((e) => e.name === own.name)
    const { deferrable: _deferrable, ...rest } = c
    constraints.push({
      ...rest,
      ...deferrableOf(own),
      def: own.def,
      name: listed ? own.name : columnConstraintName(name, c.columns[0]!, "foreign_key"),
    })
  }
  return { ...live, constraints }
}
