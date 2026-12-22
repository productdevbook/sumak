import type { CreateViewNode } from "../ast/ddl-nodes.ts"
import { compileDDL } from "../builder/ddl/db.ts"
import { runInTransaction } from "../driver/transaction.ts"
import type { Driver } from "../driver/types.ts"
import { ConnectionNotSupportedError, InvalidConfigError } from "../errors.ts"
import { isSchema, managedKinds } from "../schema/define-schema.ts"
import type { SchemaKind } from "../schema/define-schema.ts"
import type { NormalizedTable } from "../schema/table.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import type { MigrationDb } from "./db.ts"
import { diffSchemas, normalizeSchema, splitSchema } from "./diff.ts"
import type { DiffOptions, SchemaLike } from "./diff.ts"
import { HISTORY_TABLE } from "./history-table.ts"
import type { LiveColumn, Outcome } from "./live-shared.ts"
import {
  brandedSchema,
  composeTables,
  declaredForeignKeys,
  foreignKeyDef,
  uncomparedView,
  viewNode,
  withoutCheckNames,
  withoutForeignKeys,
} from "./live-sql.ts"
import { nameConstraints, noteRenamed } from "./live-tables.ts"
import type { Entry, LiveConstraint, LiveIndex, LiveTable } from "./live-tables.ts"
import { readLiveTriggers } from "./live-triggers.ts"
import type { LiveSchema } from "./live.ts"
import { renamingOf, restoreNames, shapeOfTables } from "./renames.ts"
import type { Names } from "./renames.ts"
import { MigrationRequiresDriverError } from "./runner.ts"

const PREFIX = "__sumak_t_"

const q = (name: string): string => quoteIdentifier(name, "mysql")

const text = (v: unknown): string => (v === null || v === undefined ? "" : String(v))

interface ShowColumn {
  Field: unknown
  Type: unknown
  Null: unknown
  Extra: unknown
  Collation?: unknown
}

interface ShowIndex {
  Non_unique: unknown
  Key_name: unknown
  Seq_in_index: unknown
  Column_name: unknown
  Collation: unknown
  Sub_part: unknown
  Index_type: unknown
  Expression: unknown
}

/** The columns of a table, each under the name the plan gives it. */
type NewName = (column: string) => string

const asIs: NewName = (column) => column

const inBackticks = (sql: string, rename: NewName): string =>
  sql.replace(CREATE_TOKEN, (token) =>
    token.startsWith("`") ? q(rename(token.slice(1, -1).replaceAll("``", "`"))) : token,
  )

const CREATE_TOKEN = /'(?:[^'\\]|\\.|'')*'|`(?:[^`]|``)*`|[()]|[^\s'`()]+/g

/**
 * The DEFAULT of a column line of SHOW CREATE TABLE. SHOW COLUMNS spells an expression default
 * differently for a temporary table, so the scratch table would never compare equal.
 */
function defaultOf(line: string): string | undefined {
  const tokens = [...line.matchAll(CREATE_TOKEN)]
  let depth = 0
  let from: number | undefined
  for (const [i, m] of tokens.entries()) {
    if (from === undefined) {
      if (depth === 0 && m[0] === "DEFAULT") from = tokens[i + 1]?.index
    }
    if (m[0] === "(") depth++
    else if (m[0] === ")") depth--
    if (from === undefined || m.index < from || depth > 0) continue
    const end = m.index + m[0].length
    const next = line[end]
    if (next !== undefined && next !== " " && next !== ",") continue
    const value = line.slice(from, end)
    return value === "NULL" ? undefined : value
  }
  return undefined
}

const ON_UPDATE_NOW = /\bon update current_timestamp(?:\(\d*\))?/i

const COLUMN_LINE = /^`((?:[^`]|``)*)` /

function liveColumn(
  r: ShowColumn,
  defaults: ReadonlyMap<string, string>,
  tableCollation: string,
): LiveColumn {
  const extra = text(r.Extra)
    .replace(/DEFAULT_GENERATED/gi, "")
    .replace(ON_UPDATE_NOW, "")
    .replace(/^NULL$/, "")
    .trim()
  const dflt = defaults.get(text(r.Field))
  return {
    name: text(r.Field),
    type: [text(r.Type), extra].filter(Boolean).join(" "),
    notNull: text(r.Null).toUpperCase() === "NO",
    ...(dflt === undefined ? {} : { default: dflt }),
    ...(text(r.Collation) === "" ? {} : { collation: text(r.Collation) }),
    ...(ON_UPDATE_NOW.test(text(r.Extra)) ? { onUpdateNow: true } : {}),
    ...(tableCollation === "" ? {} : { defaultCollation: tableCollation }),
  }
}

const CHECK_LINE = /^CONSTRAINT `((?:[^`]|``)*)` CHECK (.*)$/

function readKeys(
  rows: ShowIndex[],
  indexNames: ReadonlySet<string>,
): { constraints: LiveConstraint[]; indexes: LiveIndex[] } {
  const byName = new Map<string, ShowIndex[]>()
  for (const r of rows) {
    const key = text(r.Key_name)
    if (!byName.has(key)) byName.set(key, [])
    byName.get(key)!.push(r)
  }
  const constraints: LiveConstraint[] = []
  const indexes: LiveIndex[] = []
  for (const [name, parts] of byName) {
    parts.sort((a, b) => Number(a.Seq_in_index) - Number(b.Seq_in_index))
    const columns = parts.map((p) => text(p.Column_name) || text(p.Expression))
    const unique = Number(parts[0]!.Non_unique) === 0
    if (name === "PRIMARY") {
      constraints.push({
        name,
        kind: "p",
        def: `PRIMARY KEY (${columns.join(",")})`,
        columns,
        refColumns: [],
      })
    } else if (unique && !indexNames.has(name)) {
      constraints.push({
        name,
        kind: "u",
        def: `UNIQUE (${columns.join(",")})`,
        columns,
        refColumns: [],
      })
    } else {
      const method = text(parts[0]!.Index_type).toLowerCase()
      indexes.push({
        name,
        unique,
        method,
        tail: JSON.stringify([
          method,
          parts.map((p) => [
            text(p.Column_name),
            text(p.Collation),
            text(p.Sub_part),
            text(p.Expression),
          ]),
        ]),
        columns,
      })
    }
  }
  return { constraints, indexes }
}

async function readTable(
  driver: Driver,
  ref: string,
  name: string,
  indexNames: ReadonlySet<string>,
  { rename = asIs, collation = "" }: { rename?: NewName; collation?: string } = {},
): Promise<LiveTable> {
  const [columnRows, indexRows, createRows] = await Promise.all([
    driver.query(`SHOW FULL COLUMNS FROM ${ref}`, []),
    driver.query(`SHOW INDEX FROM ${ref}`, []),
    driver.query(`SHOW CREATE TABLE ${ref}`, []),
  ])
  const keyRows = (indexRows as unknown as ShowIndex[]).map((r) => ({
    ...r,
    ...(r.Column_name == null ? {} : { Column_name: rename(text(r.Column_name)) }),
    ...(r.Expression == null ? {} : { Expression: inBackticks(text(r.Expression), rename) }),
  }))
  const { constraints, indexes } = readKeys(keyRows, indexNames)
  const create = text((createRows[0] as Record<string, unknown> | undefined)?.["Create Table"])
  const defaults = new Map<string, string>()
  for (const line of create.split("\n")) {
    const column = COLUMN_LINE.exec(line.trim())
    if (column) {
      const value = defaultOf(line.trim())
      if (value !== undefined) {
        defaults.set(column[1]!.replaceAll("``", "`"), inBackticks(value, rename))
      }
      continue
    }
    const m = CHECK_LINE.exec(line.trim().replace(/,$/, ""))
    if (m) {
      constraints.push({
        name: m[1]!.replaceAll("``", "`"),
        kind: "c",
        def: `CHECK ${inBackticks(m[2]!, rename)}`,
        columns: [],
        refColumns: [],
      })
    }
  }
  return {
    name,
    columns: (columnRows as unknown as ShowColumn[])
      .map((r) => liveColumn(r, defaults, collation))
      .map((c) => ({ ...c, name: rename(c.name) })),
    constraints,
    indexes,
  }
}

async function readForeignKeys(
  driver: Driver,
  database: string,
  renamed: Names,
): Promise<Map<string, LiveConstraint[]>> {
  const rows = (await driver.query(
    `SELECT kcu.table_name AS tbl, kcu.constraint_name AS name, kcu.column_name AS col,
            kcu.referenced_table_name AS ref_table, kcu.referenced_column_name AS ref_col,
            rc.delete_rule AS on_delete, rc.update_rule AS on_update
       FROM information_schema.key_column_usage kcu
       JOIN information_schema.referential_constraints rc
         ON rc.constraint_schema = kcu.constraint_schema
        AND rc.constraint_name = kcu.constraint_name
        AND rc.table_name = kcu.table_name
      WHERE kcu.table_schema = ? AND kcu.referenced_table_name IS NOT NULL
      ORDER BY kcu.table_name, kcu.constraint_name, kcu.ordinal_position`,
    [database],
  )) as {
    tbl: unknown
    name: unknown
    col: unknown
    ref_table: unknown
    ref_col: unknown
    on_delete: unknown
    on_update: unknown
  }[]
  const out = new Map<string, LiveConstraint[]>()
  const byKey = new Map<string, LiveConstraint>()
  const rules = new Map<string, [string, string]>()
  for (const r of rows) {
    const table = renamed.table(text(r.tbl))
    const refTable = text(r.ref_table)
    const key = `${table}\u0000${text(r.name)}`
    let c = byKey.get(key)
    if (!c) {
      c = {
        name: text(r.name),
        kind: "f",
        def: "",
        columns: [],
        refTable: renamed.table(refTable),
        refColumns: [],
      }
      byKey.set(key, c)
      rules.set(key, [text(r.on_delete), text(r.on_update)])
      if (!out.has(table)) out.set(table, [])
      out.get(table)!.push(c)
    }
    c.columns.push(renamed.column(text(r.tbl), text(r.col)))
    c.refColumns.push(renamed.column(refTable, text(r.ref_col)))
  }
  for (const [key, c] of byKey) {
    const [onDelete, onUpdate] = rules.get(key)!
    c.def = foreignKeyDef(c.columns, c.refTable!, c.refColumns, onDelete, onUpdate)
  }
  return out
}

async function columnsOf(
  driver: Driver,
  database: string,
  tables: readonly string[],
): Promise<Record<string, Set<string>>> {
  const rows = (await driver.query(
    `SELECT table_name AS name, column_name AS col FROM information_schema.columns
      WHERE table_schema = ?`,
    [database],
  )) as { name: unknown; col: unknown }[]
  const out: Record<string, Set<string>> = Object.fromEntries(tables.map((t) => [t, new Set()]))
  for (const r of rows) out[text(r.name)]?.add(text(r.col))
  return out
}

export async function readLiveMysql(
  db: MigrationDb,
  desired: SchemaLike,
  namespace: string | undefined,
  excluded: (name: string) => boolean,
  recreateViews: boolean,
  renames?: DiffOptions["renames"],
): Promise<LiveSchema> {
  const driver = db.driverOrNull()
  if (!driver) throw new MigrationRequiresDriverError("readLiveSchema")
  const spec = splitSchema(desired)
  const managed: ReadonlySet<SchemaKind> = isSchema(desired) ? managedKinds(desired) : new Set()
  const desiredTables = normalizeSchema(spec.tables)

  const database =
    namespace ??
    text(((await driver.query("SELECT DATABASE() AS db", [])) as { db: unknown }[])[0]?.db)
  if (!database) {
    throw new InvalidConfigError(
      "readLiveSchema: no database is selected on the mysql connection; select one or set `namespace`",
    )
  }
  const tableRows = (await driver.query(
    `SELECT table_name AS name, table_collation AS collation FROM information_schema.tables
      WHERE table_schema = ? AND table_type = 'BASE TABLE' AND table_name <> '${HISTORY_TABLE}'
      ORDER BY table_name`,
    [database],
  )) as { name: unknown; collation?: unknown }[]
  const liveNames = tableRows.map((r) => text(r.name)).filter((name) => !excluded(name))
  const liveViews = managed.has("views")
    ? (
        (await driver.query(
          `SELECT table_name AS name, view_definition AS def FROM information_schema.views
          WHERE table_schema = ? ORDER BY table_name`,
          [database],
        )) as { name: unknown; def: unknown }[]
      )
        .map((r) => ({ name: text(r.name), def: text(r.def) }))
        .filter((v) => !excluded(v.name))
    : []
  if (liveNames.length === 0 && liveViews.length === 0) {
    return { before: {}, removals: [], warnings: [] }
  }

  if (!driver.transaction && driver.connection !== "single") {
    throw new ConnectionNotSupportedError(
      'readLiveSchema on mysql needs a driver with `transaction()` or `connection: "single"`: the scratch tables exist on one connection only, and a pool gives each call a different one',
    )
  }

  // MySQL commits a rename, so what is read is renamed here instead.
  const renaming = renamingOf(
    renames,
    renames === undefined ? {} : await columnsOf(driver, database, liveNames),
    shapeOfTables(desiredTables),
  )
  const { forward } = renaming
  const newNames = new Set(liveNames.map(forward.table))

  let counter = 0
  const nextId = (): string => `__sumak_${counter++}`
  const entriesByTable = new Map<string, Entry[]>()
  const scratchSources = new Map<string, NormalizedTable>()
  const sources = new Map<string, NormalizedTable>()
  for (const [name, t] of Object.entries(desiredTables)) {
    const { scratch, entries } = nameConstraints(t.constraints, nextId)
    entriesByTable.set(name, entries)
    sources.set(name, t)
    if (newNames.has(name)) {
      scratchSources.set(
        name,
        withoutForeignKeys({ ...t, columns: withoutCheckNames(t.columns) }, scratch),
      )
    }
  }

  const fks =
    liveNames.length > 0
      ? await readForeignKeys(driver, database, forward)
      : new Map<string, LiveConstraint[]>()
  const indexNamesOf = (name: string): Set<string> =>
    new Set((desiredTables[name]?.indexes ?? []).map((i) => i.name))

  const live = new Map<string, LiveTable>()
  const scratch = new Map<string, LiveTable>()
  const created: string[] = []
  let failure: { error: unknown } | undefined
  let cleanupFailure: { error: unknown } | undefined
  await runInTransaction(driver, "mysql", async (tx) => {
    try {
      for (const [name, source] of scratchSources) {
        const temp = PREFIX + name
        created.push(temp)
        await tx.execute(`DROP TEMPORARY TABLE IF EXISTS ${q(temp)}`, [])
        for (const node of diffSchemas({}, { [temp]: source })) {
          const step = compileDDL(
            db,
            node.type === "create_table" ? { ...node, temporary: true } : node,
          )
          await tx.execute(step.sql, step.params)
        }
      }
      for (const liveName of liveNames) {
        const name = forward.table(liveName)
        const table = await readTable(
          tx,
          `${q(database)}.${q(liveName)}`,
          name,
          indexNamesOf(name),
          {
            rename: (column) => forward.column(liveName, column),
            collation: text(tableRows.find((r) => text(r.name) === liveName)?.collation),
          },
        )
        const keys = fks.get(name) ?? []
        table.constraints.push(...keys)
        const declared = indexNamesOf(name)
        table.indexes = table.indexes.filter(
          (i) =>
            declared.has(i.name) ||
            i.unique ||
            !keys.some((k) => k.columns.join(",") === i.columns.join(",")),
        )
        live.set(name, table)
      }
      for (const name of scratchSources.keys()) {
        const entries = entriesByTable.get(name) ?? []
        const table = await readTable(tx, q(PREFIX + name), name, indexNamesOf(name))
        const pk = entries.find((e) => e.kind === "p")
        for (const c of table.constraints) if (c.kind === "p" && pk) c.name = pk.name
        table.constraints.push(...declaredForeignKeys(sources.get(name)!, entries))
        scratch.set(name, table)
      }
    } catch (error) {
      failure = { error }
    }
    for (const temp of created) {
      try {
        await tx.execute(`DROP TEMPORARY TABLE IF EXISTS ${q(temp)}`, [])
      } catch (error) {
        cleanupFailure ??= { error }
      }
    }
  })
  if (failure) throw failure.error
  if (cleanupFailure) throw cleanupFailure.error

  noteRenamed(live, renaming)
  const out: Outcome = { removals: [], warnings: [] }
  const tables = composeTables(desiredTables, entriesByTable, live, scratch, out, "mysql", excluded)
  for (const [name, table] of live) {
    for (const column of table.columns) {
      const wanted = desiredTables[name]?.columns[column.name]?._def.dataType
      if (
        /^timestamp\b/i.test(column.type) &&
        (wanted === "timestamp" || wanted === "timestamptz")
      ) {
        out.warnings.push(
          `${name}.${column.name}: the column is TIMESTAMP and the schema wants datetime(6); ALTER TABLE \`${name}\` MODIFY \`${column.name}\` datetime(6) converts the stored values through the session time zone, so run SET time_zone = '+00:00' in the same session first`,
        )
      }
    }
  }

  const views: Record<string, CreateViewNode> = {}
  if (managed.has("views")) {
    for (const l of liveViews) {
      const user = spec.views[l.name]
      if (user) {
        views[l.name] = uncomparedView(user, l.def, recreateViews, out)
      } else {
        views[l.name] = viewNode(l.name, l.def)
        out.removals.push(`view ${l.name}`)
      }
    }
  }
  const triggers = managed.has("triggers")
    ? await readLiveTriggers({
        db,
        driver,
        dialect: "mysql",
        namespace: database,
        declared: spec.triggers,
        tables: desiredTables,
        excluded,
        renaming,
        out,
      })
    : []
  return {
    before: brandedSchema(restoreNames(tables, renaming), views, triggers),
    removals: out.removals,
    warnings: out.warnings,
  }
}
