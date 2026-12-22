import type { DDLNode, Deferrable, ForeignKeyAction } from "../ast/ddl-nodes.ts"
import { tableRef } from "../ast/nodes.ts"
import { compileDDL } from "../builder/ddl/db.ts"
import { runInTransaction } from "../driver/transaction.ts"
import type { Driver } from "../driver/types.ts"
import { expressionSignature, indexSignature } from "../introspect/sqlite-sql.ts"
import { introspectSqlite, sqliteTypeName } from "../introspect/sqlite.ts"
import type { IntrospectedTable } from "../introspect/types.ts"
import { ColumnBuilder, serial } from "../schema/column.ts"
import type { ColumnDef } from "../schema/column.ts"
import { isSchema, managedKinds } from "../schema/define-schema.ts"
import { syncTriggerNames } from "../schema/fts5-sync.ts"
import { withSqliteOptions } from "../schema/table.ts"
import type { ForeignKeyDef, IndexDef, NormalizedTable, TableConstraints } from "../schema/table.ts"
import { columnConstraintName } from "../utils/constraint-name.ts"
import { isMarkedLive, markLive } from "./constraints.ts"
import type { MigrationDb } from "./db.ts"
import { isSearchTable } from "./diff-fts5.ts"
import { diffSchemas, normalizeSchema, splitSchema } from "./diff.ts"
import type { DiffOptions, SchemaLike } from "./diff.ts"
import { keptDeferral, liveBuilder, mergedColumn, raw, same } from "./live-shared.ts"
import type { LiveColumn, Outcome } from "./live-shared.ts"
import { brandedSchema } from "./live-sql.ts"
import { readLiveTriggers } from "./live-triggers.ts"
import type { LiveSchema } from "./live.ts"
import { noteSqliteTable } from "./rebuild-sqlite.ts"
import type { SqliteTableFacts } from "./rebuild-sqlite.ts"
import { renamingOf, restoreNames, shapeOfLive, shapeOfTables, undoRenames } from "./renames.ts"
import type { Names, Renaming } from "./renames.ts"
import { MigrationRequiresDriverError } from "./runner.ts"
import {
  collationOf,
  columnTexts,
  deferrableKeys,
  isAutoincrement,
  outline,
  sameNames,
} from "./sqlite-text.ts"
import type { DeferrableKey } from "./sqlite-text.ts"

const PREFIX = "__sumak_scratch_"

class RolledBack extends Error {}

interface SqliteColumn extends LiveColumn {
  generated?: { expression: string; stored: boolean }
}

interface SqliteTable {
  name: string
  columns: SqliteColumn[]
  intro: IntrospectedTable
  definitions: ReadonlyMap<string, string>
  autoincrement: boolean
  deferrable: readonly DeferrableKey[]
  triggers: { name: string; sql: string }[]
}

interface SqliteState {
  tables: Map<string, SqliteTable>
  indexSql: Map<string, string>
  rawIndexes: Map<string, string>
  search: ReadonlyMap<string, IntrospectedTable>
  warnings: readonly string[]
}

const norm = (s: string): string => s.trim().replace(/\s+/g, " ")

const KEYWORD_DEFAULTS: Readonly<Record<string, string>> = { true: "1", false: "0", null: "NULL" }

/** SQLite keeps a default as it was written: TRUE and 1 are the same value. */
function defaultText(text: string): string {
  const word = text.toLowerCase()
  return Object.hasOwn(KEYWORD_DEFAULTS, word) ? KEYWORD_DEFAULTS[word]! : text
}

async function readState(driver: Driver): Promise<SqliteState> {
  const intro = await introspectSqlite(driver)
  const stored = (await driver.query(
    `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid`,
    [],
  )) as { type: string; name: string; tbl_name: string; sql: string }[]
  const tables = new Map<string, SqliteTable>()
  const search = new Map<string, IntrospectedTable>()
  for (const t of intro.tables) {
    if (t.fts5 !== undefined) {
      search.set(t.name, t)
      continue
    }
    const text = stored.find((o) => o.type === "table" && o.name === t.name)?.sql ?? ""
    const rows = (await driver.query(
      `PRAGMA table_xinfo("${t.name.replaceAll('"', '""')}")`,
      [],
    )) as {
      name: string
      type: string
      notnull: number
      dflt_value: string | null
      pk: number
      hidden: number
    }[]
    const definitions = columnTexts(text)
    tables.set(t.name, {
      name: t.name,
      definitions,
      autoincrement: isAutoincrement(text),
      deferrable: deferrableKeys(text),
      triggers: stored
        .filter((o) => o.type === "trigger" && o.tbl_name.toLowerCase() === t.name.toLowerCase())
        .map(({ name, sql }) => ({ name, sql })),
      columns: rows
        .filter((r) => r.hidden !== 1)
        .map((r) => ({
          name: r.name,
          type: sqliteTypeName(r.type),
          // SQLite lets a primary key column hold NULL unless told otherwise; a schema cannot say so.
          notNull: r.notnull === 1 || r.pk > 0,
          collation: collationOf(definitions.get(r.name) ?? "") ?? "BINARY",
          defaultCollation: "BINARY",
          ...(r.dflt_value === null ? {} : { default: defaultText(r.dflt_value) }),
          ...(r.hidden > 1 ? { generated: generatedOf(definitions.get(r.name))! } : {}),
        })),
      intro: t,
    })
  }
  const indexes = stored.filter((o) => o.type === "index")
  return {
    tables,
    indexSql: new Map(indexes.map((r) => [r.name, indexSignature(r.sql)])),
    rawIndexes: new Map(indexes.map((r) => [r.name, r.sql])),
    search,
    warnings: (intro.warnings ?? []).filter((w) => w.startsWith("FTS5 table ")),
  }
}

/** The expression of a generated column, which no pragma returns. */
function generatedOf(definition: string | undefined): SqliteColumn["generated"] {
  if (definition === undefined) return undefined
  const line = outline(definition)
  const as = /\bAS\s*\(/i.exec(line)
  if (as === null) return undefined
  const from = as.index + as[0].length
  const close = line.indexOf(")", from)
  return {
    expression: norm(definition.slice(from, close)),
    stored: /\bSTORED\b/i.test(line.slice(close)),
  }
}

interface Keys {
  pk: string[]
  uniques: string[][]
  fks: ForeignKeyDef[]
  checks: { name?: string; expression: string }[]
}

function keysOf(
  t: IntrospectedTable,
  strip: (s: string) => string,
  skip: ReadonlySet<string>,
  excluded: (name: string) => boolean,
): Keys {
  const uniques: string[][] = (t.constraints?.uniques ?? []).map((u) => [...u.columns])
  for (const c of t.columns) {
    if (c.isUnique && !uniques.some((u) => same(u, [c.name]))) uniques.push([c.name])
  }
  const pk =
    t.constraints?.primaryKey?.columns ?? t.columns.filter((c) => c.isPrimaryKey).map((c) => c.name)
  return {
    pk: [...pk],
    uniques,
    fks: foreignKeysOf(t, strip).flatMap(({ name: _name, ...f }) =>
      excluded(f.references.table) ? [] : [f],
    ),
    checks: (t.constraints?.checks ?? [])
      .filter((c) => c.name === undefined || !skip.has(strip(c.name)))
      .map((c) => ({
        ...(c.name === undefined ? {} : { name: strip(c.name) }),
        expression: norm(strip(c.expression)),
      })),
  }
}

/** The reader lists a named key of one column both on the column and among the constraints. */
function foreignKeysOf(t: IntrospectedTable, strip: (s: string) => string): ForeignKeyDef[] {
  const out = (t.constraints?.foreignKeys ?? []).map((f): ForeignKeyDef => ({
    ...(f.name === undefined ? {} : { name: f.name }),
    columns: [...f.columns],
    references: { table: strip(f.references.table), columns: [...f.references.columns] },
    ...actionsOf(f),
  }))
  for (const { name, references: ref } of t.columns) {
    if (ref === undefined) continue
    const key = { columns: [name], references: { table: strip(ref.table), columns: [ref.column] } }
    if (out.some((f) => sameTarget(f, key))) continue
    out.push({ ...key, ...actionsOf(ref) })
  }
  return out
}

const sameTarget = (a: ForeignKeyDef, b: ForeignKeyDef): boolean =>
  same([a.columns, a.references], [b.columns, b.references])

function actionsOf(f: {
  readonly onDelete?: string
  readonly onUpdate?: string
}): Pick<ForeignKeyDef, "onDelete" | "onUpdate"> {
  return {
    ...(f.onDelete === undefined ? {} : { onDelete: f.onDelete as ForeignKeyAction }),
    ...(f.onUpdate === undefined ? {} : { onUpdate: f.onUpdate as ForeignKeyAction }),
  }
}

/** ADD COLUMN brings the keys a new column declares itself, so the live table does not lack them. */
function withoutNewColumns(
  keys: Keys,
  user: NormalizedTable,
  live: SqliteTable,
  scratch: SqliteTable,
): Keys {
  const own = new Map(
    Object.entries(user.columns)
      .filter(([c]) => !live.columns.some((l) => l.name === c))
      .map(([c, b]) => [c, b._def]),
  )
  if (own.size === 0) return keys
  const checks = [...keys.checks]
  for (const [column, def] of own) {
    if (def.check === undefined) continue
    const text = norm(scratch.definitions.get(column) ?? "")
    const { name } = def.check
    const at = checks.findIndex((c) =>
      name === undefined ? c.name === undefined && text.includes(c.expression) : c.name === name,
    )
    if (at !== -1) checks.splice(at, 1)
  }
  const single = (columns: readonly string[]): ColumnDef | undefined =>
    columns.length === 1 ? own.get(columns[0]!) : undefined
  return {
    ...keys,
    uniques: keys.uniques.filter((u) => single(u)?.isUnique !== true),
    fks: keys.fks.filter((f) => single(f.columns)?.references === undefined),
    checks,
  }
}

type MutableDef = { -readonly [K in keyof ColumnDef]?: ColumnDef[K] }
type Differs = (
  label: (item: unknown) => string,
  live: unknown[],
  scratch: unknown[],
  signature?: (item: unknown) => string,
) => boolean
type MutableConstraints = { -readonly [K in keyof TableConstraints]: TableConstraints[K] }

/**
 * The schema's own keys, with each kind the live table holds differently replaced by the live
 * ones. A kind that is the same keeps the schema's definitions, so the diff finds nothing in it.
 */
function mergeKeys(
  name: string,
  user: NormalizedTable,
  columns: NormalizedTable["columns"],
  live: Keys,
  scratch: Keys,
  out: Outcome,
): { columns: NormalizedTable["columns"]; constraints: MutableConstraints } {
  const constraints: MutableConstraints = { ...user.constraints }
  const cleared: (keyof ColumnDef)[] = []
  const differs: Differs = (label, a, b, signature = label) => {
    const wanted = b.map(signature)
    const extra: string[] = []
    for (const item of a) {
      const at = wanted.indexOf(signature(item))
      if (at === -1) extra.push(label(item))
      else wanted.splice(at, 1)
    }
    for (const item of extra.slice(wanted.length)) {
      out.removals.push(`constraint ${item} on ${name}`)
    }
    return extra.length > 0 || wanted.length > 0
  }
  const list = (item: unknown): string => (item as string[]).join(", ")

  if (
    differs(
      (k) => `PRIMARY KEY (${list(k)})`,
      live.pk.length ? [live.pk] : [],
      scratch.pk.length ? [scratch.pk] : [],
    )
  ) {
    cleared.push("isPrimaryKey")
    delete constraints.primaryKey
    if (live.pk.length > 0) constraints.primaryKey = markLive({ columns: live.pk })
  }
  if (differs((k) => `UNIQUE (${list(k)})`, live.uniques, scratch.uniques)) {
    cleared.push("isUnique")
    constraints.uniques = live.uniques.map((u) => markLive({ columns: u }))
  }
  const key = (item: unknown): string => {
    const f = item as ForeignKeyDef
    return `FOREIGN KEY (${f.columns.join(", ")}) REFERENCES ${f.references.table} (${f.references.columns.join(", ")}) ON DELETE ${f.onDelete ?? "NO ACTION"} ON UPDATE ${f.onUpdate ?? "NO ACTION"}`
  }
  if (differs(key, live.fks, scratch.fks)) {
    cleared.push("references")
    constraints.foreignKeys = live.fks.map((f) => markLive(f))
  }
  const lacking = mergeChecks(user, constraints, cleared, live, scratch, differs)

  if (cleared.length === 0 && lacking.size === 0) return { columns, constraints }
  return {
    constraints,
    columns: Object.fromEntries(
      Object.entries(columns).map(([column, builder]) => {
        const def: MutableDef = { ...builder._def }
        const name = def.check?.name
        for (const field of cleared) {
          if (field !== "check" || name === undefined) delete def[field]
        }
        if (name !== undefined && lacking.has(name)) delete def.check
        return [column, new ColumnBuilder(builder._def.dataType, def)]
      }),
    ),
  }
}

/** The schema's own foreign keys, with the deferral the live ones have. */
function withLiveDeferral(
  table: string,
  user: NormalizedTable,
  keys: { columns: NormalizedTable["columns"]; constraints: TableConstraints | undefined },
  live: readonly DeferrableKey[],
  out: Outcome,
): { columns: NormalizedTable["columns"]; constraints: TableConstraints | undefined } {
  const declared = [
    ...(user.constraints?.foreignKeys ?? []),
    ...Object.entries(user.columns).map(([column, b]) => ({
      columns: [column],
      deferrable: b._def.references?.deferrable,
    })),
  ].filter((f) => f.deferrable !== undefined)
  if (declared.length === 0 && live.every((k) => !k.deferrable)) return keys
  const kept = (names: readonly string[]): Deferrable | undefined =>
    keptDeferral(
      `foreign key (${names.join(", ")}) on "${table}"`,
      live.find((k) => sameNames(k.columns, names))?.deferrable,
      declared.find((f) => sameNames(f.columns, names))?.deferrable,
      out,
    )
  const { constraints } = keys
  return {
    columns: Object.fromEntries(
      Object.entries(keys.columns).map(([column, builder]) => {
        const ref = builder._def.references
        if (ref === undefined) return [column, builder]
        const deferrable = kept([column])
        if (deferrable === ref.deferrable) return [column, builder]
        const def = { ...builder._def, references: { ...ref, deferrable } }
        return [column, new ColumnBuilder(def.dataType, def)]
      }),
    ),
    constraints:
      constraints?.foreignKeys === undefined
        ? constraints
        : {
            ...constraints,
            foreignKeys: constraints.foreignKeys.map((f) => {
              const deferrable = kept(f.columns)
              if (deferrable === f.deferrable) return f
              const next = { ...f, deferrable }
              return isMarkedLive(f) ? markLive(next) : next
            }),
          },
  }
}

/**
 * A named check is compared alone, so that a change of one leaves the others; the rest go together.
 * Returns the names of the schema's checks the live table lacks or has with another expression.
 */
function mergeChecks(
  user: NormalizedTable,
  constraints: MutableConstraints,
  cleared: (keyof ColumnDef)[],
  live: Keys,
  scratch: Keys,
  differs: Differs,
): Set<string> {
  const label = (item: unknown): string => {
    const c = item as Keys["checks"][number]
    return c.name === undefined ? `CHECK (${c.expression})` : `${c.name} CHECK (${c.expression})`
  }
  const text = (item: unknown): string => {
    const c = item as Keys["checks"][number]
    return label({ ...c, expression: expressionSignature(c.expression) })
  }
  const lacking = new Set<string>()
  if (!differs(label, live.checks, scratch.checks, text)) return lacking
  const isNamed = (c: { name?: string }): boolean => c.name !== undefined
  const wanted = new Set(scratch.checks.map(text))
  const found = new Set(live.checks.map(text))
  const unnamed = (keys: Keys): string[] =>
    keys.checks
      .filter((c) => !isNamed(c))
      .map(text)
      .sort()
  const sameUnnamed = same(unnamed(live), unnamed(scratch))
  if (!sameUnnamed) cleared.push("check")
  const kept = (user.constraints?.checks ?? []).filter((c) => {
    if (c.name === undefined) return sameUnnamed
    const own = scratch.checks.find((s) => s.name === c.name)
    return own !== undefined && found.has(text(own))
  })
  const replaced = live.checks.filter((c) => (isNamed(c) ? !wanted.has(text(c)) : !sameUnnamed))
  constraints.checks = [...kept, ...replaced.map((c) => markLive(c))]
  for (const c of scratch.checks) {
    if (c.name !== undefined && !found.has(text(c))) lacking.add(c.name)
  }
  return lacking
}

function scratchTables(tables: Record<string, NormalizedTable>): Record<string, NormalizedTable> {
  const prefixed = (name: string): string => (name in tables ? PREFIX + name : name)
  const out: Record<string, NormalizedTable> = {}
  for (const [name, t] of Object.entries(tables)) {
    const columns = Object.fromEntries(
      Object.entries(t.columns).map(([c, b]) => {
        const ref = b._def.references
        return [
          c,
          ref
            ? new ColumnBuilder(b._def.dataType, {
                ...b._def,
                references: { ...ref, table: prefixed(ref.table) },
              })
            : b,
        ]
      }),
    )
    const constraints: TableConstraints | undefined = t.constraints && {
      ...t.constraints,
      ...(t.constraints.foreignKeys
        ? {
            foreignKeys: t.constraints.foreignKeys.map((f) => ({
              ...f,
              references: { ...f.references, table: prefixed(f.references.table) },
            })),
          }
        : {}),
    }
    out[PREFIX + name] = withSqliteOptions(
      {
        columns,
        ...(constraints ? { constraints } : {}),
        ...(t.indexes ? { indexes: t.indexes.map((i) => ({ ...i, name: PREFIX + i.name })) } : {}),
      },
      t,
    )
  }
  return out
}

/** The tables, or their scratch copies, of what was read. */
function sideOf(
  both: SqliteState,
  own: (name: string) => boolean,
  nameOf: (text: string) => string,
): SqliteState {
  return {
    ...both,
    tables: new Map(
      [...both.tables].filter(([name]) => own(name)).map(([name, t]) => [nameOf(name), t]),
    ),
    indexSql: new Map(
      [...both.indexSql]
        .filter(([name]) => own(name))
        .map(([name, sql]) => [nameOf(name), nameOf(sql)]),
    ),
  }
}

/** For a `plan`: `checkedRebuild` runs the text SQLite has after the rename. */
const STALE = "-- as it was before the rename; push runs the text SQLite makes of it\n"

/**
 * The live tables as they are after the renames, without making them: a table and a column get
 * their new names here, and an expression is that of `next` where the same definition of the scratch
 * tables has it in `old`, under the names of the database. One the scratch tables lack belongs to
 * something that differs, and stays.
 */
function underNewNames(
  live: SqliteState,
  names: Names,
  old: SqliteState,
  next: SqliteState,
  strip: (s: string) => string,
): SqliteState {
  const tables = new Map<string, SqliteTable>()
  const rawIndexes = new Map(live.rawIndexes)
  for (const [key, t] of live.tables) {
    const now = names.table(key)
    const own = (column: string): string => names.column(key, column)
    const was = old.tables.get(key)
    const after = next.tables.get(now)
    const texts = new Map<string, string>()
    const pair = (a: string | undefined, b: string | undefined): void => {
      if (a !== undefined && b !== undefined) texts.set(expressionSignature(strip(a)), strip(b))
    }
    for (const [i, c] of (was?.intro.constraints?.checks ?? []).entries()) {
      pair(c.expression, after?.intro.constraints?.checks?.[i]?.expression)
    }
    for (const [i, c] of (was?.columns ?? []).entries()) {
      pair(c.generated?.expression, after?.columns[i]?.generated?.expression)
    }
    const expression = (text: string): string => texts.get(expressionSignature(text)) ?? text
    const { constraints, indexes } = t.intro
    const moved = now !== key || t.columns.some((c) => own(c.name) !== c.name)
    if (moved) {
      for (const { name } of indexes ?? []) {
        const sql = rawIndexes.get(name)
        if (sql !== undefined) rawIndexes.set(name, STALE + sql)
      }
    }
    tables.set(now, {
      ...t,
      name: now,
      definitions: new Map([...t.definitions].map(([c, text]) => [own(c), text])),
      deferrable: t.deferrable.map((k) => ({ ...k, columns: k.columns.map(own) })),
      triggers: moved ? t.triggers.map((o) => ({ ...o, sql: STALE + o.sql })) : t.triggers,
      columns: t.columns.map((c) => ({
        ...c,
        name: own(c.name),
        ...(c.generated === undefined
          ? {}
          : { generated: { ...c.generated, expression: expression(c.generated.expression) } }),
      })),
      intro: {
        ...t.intro,
        name: now,
        columns: t.intro.columns.map((c) => ({
          ...c,
          name: own(c.name),
          ...(c.references === undefined
            ? {}
            : {
                references: {
                  ...c.references,
                  table: names.table(c.references.table),
                  column: names.column(c.references.table, c.references.column),
                },
              }),
        })),
        ...(constraints === undefined
          ? {}
          : {
              constraints: {
                ...(constraints.primaryKey === undefined
                  ? {}
                  : {
                      primaryKey: {
                        ...constraints.primaryKey,
                        columns: constraints.primaryKey.columns.map(own),
                      },
                    }),
                ...(constraints.uniques === undefined
                  ? {}
                  : {
                      uniques: constraints.uniques.map((u) => ({
                        ...u,
                        columns: u.columns.map(own),
                      })),
                    }),
                ...(constraints.checks === undefined
                  ? {}
                  : {
                      checks: constraints.checks.map((c) => ({
                        ...c,
                        expression: expression(c.expression),
                      })),
                    }),
                ...(constraints.foreignKeys === undefined
                  ? {}
                  : {
                      foreignKeys: constraints.foreignKeys.map((f) => ({
                        ...f,
                        columns: f.columns.map(own),
                        references: {
                          table: names.table(f.references.table),
                          columns: f.references.columns.map((r) =>
                            names.column(f.references.table, r),
                          ),
                        },
                      })),
                    }),
              },
            }),
        ...(indexes === undefined
          ? {}
          : {
              indexes: indexes.map((i) => ({
                ...i,
                columns: i.columns.map((c) =>
                  typeof c === "string"
                    ? own(c)
                    : { ...c, ...(c.column === undefined ? {} : { column: own(c.column) }) },
                ),
              })),
            }),
      },
    })
  }
  const indexSql = new Map(
    [...live.indexSql].map(([name, sql]) => [
      name,
      sql === old.indexSql.get(name) ? (next.indexSql.get(name) ?? sql) : sql,
    ]),
  )
  return { ...live, tables, indexSql, rawIndexes }
}

function optionsOf(intro: IntrospectedTable): Pick<NormalizedTable, "strict" | "withoutRowid"> {
  return {
    ...(intro.strict ? { strict: true } : {}),
    ...(intro.withoutRowid ? { withoutRowid: true } : {}),
  }
}

function liveIndex(name: string, intro: IntrospectedTable): IndexDef {
  const idx = intro.indexes?.find((i) => i.name === name)
  return markLive({
    name,
    columns: (idx?.columns ?? []).filter((c): c is string => typeof c === "string"),
    ...(idx?.unique ? { unique: true } : {}),
  })
}

export async function readLiveSqlite(
  db: MigrationDb,
  desired: SchemaLike,
  excluded: (name: string) => boolean,
  renames?: DiffOptions["renames"],
): Promise<LiveSchema> {
  const driver = db.driverOrNull()
  if (!driver) throw new MigrationRequiresDriverError("readLiveSchema")
  const spec = splitSchema(desired)
  const desiredTables = normalizeSchema(spec.tables)
  const plainTables = Object.fromEntries(
    Object.entries(desiredTables).filter(([, table]) => !isSearchTable(table)),
  )
  const strip = (s: string): string => s.replaceAll(PREFIX, "")

  let result: LiveSchema | undefined
  try {
    await runInTransaction(driver, "sqlite", async (tx) => {
      const all = await readState(tx)
      if ([...all.tables.keys(), ...all.search.keys()].every(excluded)) {
        result = { before: {}, removals: [], warnings: [...all.warnings] }
        throw new RolledBack()
      }
      const renaming = renamingOf(
        renames,
        shapeOfLive(
          new Map<string, { readonly columns: readonly { readonly name: string }[] }>([
            ...all.tables,
            ...all.search,
          ]),
          excluded,
        ),
        shapeOfTables(desiredTables),
      )
      const run = async (nodes: readonly DDLNode[]): Promise<void> => {
        for (const node of nodes) {
          const step = compileDDL(db, node)
          await tx.execute(step.sql, step.params)
        }
      }
      const isScratch = (name: string): boolean => name.startsWith(PREFIX)
      await run(diffSchemas({}, scratchTables(plainTables)))
      const scratch = sideOf(await readState(tx), isScratch, strip)
      let live = sideOf(
        all,
        (name) => !isScratch(name),
        (text) => text,
      )
      for (const name of live.tables.keys()) if (excluded(name)) live.tables.delete(name)
      if (!renaming.empty) {
        const plain = ([key]: readonly [string, unknown]): boolean =>
          Object.hasOwn(plainTables, key)
        const plainRenaming: Renaming = {
          ...renaming,
          columns: new Map([...renaming.columns].filter(plain)),
          entries: {
            ...renaming.entries,
            tables: Object.fromEntries(
              Object.entries(renaming.entries.tables).filter(([, to]) => plain([to, undefined])),
            ),
          },
        }
        await run(undoRenames(plainRenaming, (key) => tableRef(PREFIX + key)))
        const old = sideOf(await readState(tx), isScratch, strip)
        live = underNewNames(live, renaming.forward, old, scratch, strip)
      }
      const out: Outcome = { removals: [], warnings: [...all.warnings] }
      const found = [...all.search.values()]
      const tables = {
        ...compose(plainTables, live, scratch, strip, excluded, renaming, out),
        ...liveSearchTables(
          found.filter((t) => !excluded(t.name)),
          desiredTables,
          renaming,
          out,
        ),
      }
      const managed = isSchema(desired) && managedKinds(desired).has("triggers")
      const searchOf = new Map(
        found.flatMap((t) => syncTriggerNames(t.name).map((trigger) => [trigger, t.name] as const)),
      )
      const standing = (trigger: string): "foreign" | "replaced" | undefined => {
        const search = searchOf.get(trigger)
        if (search === undefined) return managed ? undefined : "foreign"
        if (excluded(search)) return "foreign"
        const wanted = desiredTables[renaming.forward.table(search)]?.fts5
        if (wanted === undefined) return undefined
        // fts5() makes triggers only for a table with content; under its names these are the user's.
        const makesThem = wanted.content !== undefined && wanted.sync !== false
        return makesThem ? "replaced" : managed ? undefined : "foreign"
      }
      const before =
        managed ||
        found.some((t) => !excluded(t.name)) ||
        Object.values(desiredTables).some(isSearchTable)
          ? brandedSchema(
              tables,
              {},
              await readLiveTriggers({
                db,
                driver: tx,
                dialect: "sqlite",
                declared: spec.triggers,
                tables: desiredTables,
                excluded,
                renaming,
                standing,
                out,
              }),
            )
          : tables
      result = { before, removals: out.removals, warnings: out.warnings }
      throw new RolledBack()
    })
  } catch (err) {
    if (!(err instanceof RolledBack)) throw err
  }
  return result!
}

/** The FTS5 tables under the names the database has; the diff compares what their statements say. */
function liveSearchTables(
  found: readonly IntrospectedTable[],
  desired: Readonly<Record<string, NormalizedTable>>,
  renaming: Renaming,
  out: Outcome,
): Record<string, NormalizedTable> {
  return Object.fromEntries(
    found.map((t) => {
      const name = renaming.forward.table(t.name)
      const wanted = Object.hasOwn(desired, name) ? desired[name] : undefined
      if (wanted === undefined) out.removals.push(`table ${name}`)
      else if (t.fts5!.content === undefined) {
        for (const c of t.columns) {
          const column = renaming.forward.column(t.name, c.name)
          if (!Object.hasOwn(wanted.columns, column)) out.removals.push(`column ${name}.${column}`)
        }
      }
      const columns: Record<string, ColumnBuilder<any, any, any>> = { rowid: serial().primaryKey() }
      for (const c of t.columns) columns[c.name] = new ColumnBuilder("text")
      const table: NormalizedTable = { columns, fts5: { ...t.fts5, sync: false } }
      return [t.name, table]
    }),
  )
}

function generatedDef(c: SqliteColumn): MutableDef {
  return c.generated === undefined
    ? {}
    : {
        isGenerated: true,
        generated: {
          expression: raw(c.generated.expression),
          ...(c.generated.stored ? { stored: true } : {}),
        },
      }
}

function liveColumnBuilder(c: SqliteColumn): ColumnBuilder<unknown> {
  const builder = liveBuilder(c, "sqlite")
  return c.generated === undefined
    ? builder
    : new ColumnBuilder(c.type, { ...builder._def, ...generatedDef(c) })
}

const generatedSignature = ({ generated: g }: SqliteColumn): unknown =>
  g && [expressionSignature(g.expression), g.stored]

function mergedGenerated(
  merged: ColumnBuilder<any, any, any>,
  live: SqliteColumn,
  scratch: SqliteColumn,
): ColumnBuilder<any, any, any> {
  if (same(generatedSignature(live), generatedSignature(scratch))) return merged
  const { generated: _generated, isGenerated: _isGenerated, ...def } = merged._def
  return new ColumnBuilder(def.dataType, { ...def, ...generatedDef(live) })
}

const factsOf = (
  table: SqliteTable,
  state: SqliteState,
  foreignKeys: readonly ForeignKeyDef[] = [],
): SqliteTableFacts => ({
  autoincrement: table.autoincrement,
  deferrable: table.deferrable,
  foreignKeys,
  indexes: state.rawIndexes,
  triggers: table.triggers,
})

function compose(
  desired: Record<string, NormalizedTable>,
  live: SqliteState,
  scratch: SqliteState,
  strip: (s: string) => string,
  excluded: (name: string) => boolean,
  renaming: Renaming,
  out: Outcome,
): Record<string, NormalizedTable> {
  const tables: Record<string, NormalizedTable> = {}
  for (const [name, l] of live.tables) {
    const user = desired[name]
    if (!user) {
      out.removals.push(`table ${name}`)
      tables[name] = {
        columns: Object.fromEntries(l.columns.map((c) => [c.name, liveColumnBuilder(c)])),
        indexes: (l.intro.indexes ?? []).map((i) => liveIndex(i.name, l.intro)),
        ...optionsOf(l.intro),
      }
      noteSqliteTable(tables[name], factsOf(l, live))
      continue
    }
    const s = scratch.tables.get(name)
    const uncompared = foreignKeysOf(l.intro, strip).filter((f) => excluded(f.references.table))
    for (const f of uncompared) {
      const key = f.name === undefined ? `(${f.columns.join(", ")})` : `"${f.name}"`
      out.warnings.push(
        `foreign key ${key} on "${name}" references the excluded table "${f.references.table}"; it is not compared`,
      )
    }
    const columns: NormalizedTable["columns"] = {}
    const listed = new Set<string>()
    const liveChecks: { name: string; expression: string }[] = []
    for (const [cname, builder] of Object.entries(user.columns)) {
      const lc = l.columns.find((c) => c.name === cname)
      if (!lc) continue
      const sc = s?.columns.find((c) => c.name === cname)
      if (sc && lc.type !== sc.type && lc.type === builder._def.dataType.toLowerCase()) {
        out.warnings.push(
          `${name}.${cname}: declared as ${lc.type}, which SQLite reads with a different affinity than the ${sc.type} the schema now creates; SQLite cannot alter a column type, recreate the table to change it`,
        )
      }
      const merged = sc
        ? mergedGenerated(mergedColumn(builder, lc, sc, "sqlite", { table: name, out }), lc, sc)
        : builder
      const values = merged._def.oneOf
      if (values === undefined) {
        columns[cname] = merged
        continue
      }
      const wanted = columnConstraintName(name, cname, "check")
      // SQLite renames a column in the text of its CHECK, not the CHECK itself.
      const named = [
        wanted,
        columnConstraintName(
          renaming.backward.table(name),
          renaming.backward.column(name, cname),
          "check",
        ),
      ]
      const own = l.intro.constraints?.checks?.find((c) => named.includes(c.name ?? ""))
      for (const n of named) listed.add(n)
      const expected = s?.intro.constraints?.checks?.find(
        (c) => c.name !== undefined && strip(c.name) === wanted,
      )
      if (
        own?.name === wanted &&
        expected !== undefined &&
        expressionSignature(own.expression) === expressionSignature(strip(expected.expression))
      ) {
        columns[cname] = merged
        continue
      }
      const { oneOf: _oneOf, ...rest } = merged._def
      columns[cname] = new ColumnBuilder(rest.dataType, rest)
      if (own !== undefined) liveChecks.push({ name: own.name!, expression: own.expression })
    }
    for (const lc of l.columns) {
      if (Object.hasOwn(user.columns, lc.name)) continue
      columns[lc.name] = liveColumnBuilder(lc)
      out.removals.push(`column ${name}.${lc.name}`)
    }
    const keys = withLiveDeferral(
      name,
      user,
      s
        ? mergeKeys(
            name,
            user,
            columns,
            keysOf(l.intro, strip, listed, excluded),
            withoutNewColumns(keysOf(s.intro, strip, listed, excluded), user, l, s),
            out,
          )
        : { columns, constraints: user.constraints },
      l.deferrable,
      out,
    )
    const indexes: IndexDef[] = []
    for (const idx of user.indexes ?? []) {
      const sql = live.indexSql.get(idx.name)
      if (sql === undefined) continue
      indexes.push(sql === scratch.indexSql.get(idx.name) ? idx : liveIndex(idx.name, l.intro))
    }
    for (const li of l.intro.indexes ?? []) {
      if ((user.indexes ?? []).some((i) => i.name === li.name)) continue
      indexes.push(liveIndex(li.name, l.intro))
      out.removals.push(`index ${li.name}`)
    }
    const constraints: TableConstraints | undefined =
      liveChecks.length === 0
        ? keys.constraints
        : {
            ...keys.constraints,
            checks: [...(keys.constraints?.checks ?? []), ...liveChecks.map((c) => markLive(c))],
          }
    tables[name] = {
      columns: keys.columns,
      ...(constraints ? { constraints } : {}),
      indexes,
      ...(user.comment === undefined ? {} : { comment: user.comment }),
      ...optionsOf(l.intro),
    }
    const declared = s ? foreignKeysOf(s.intro, strip) : []
    const undeclared = uncompared.filter((f) => !declared.some((d) => sameTarget(d, f)))
    noteSqliteTable(tables[name], factsOf(l, live, undeclared))
  }
  return restoreNames(tables, renaming)
}
