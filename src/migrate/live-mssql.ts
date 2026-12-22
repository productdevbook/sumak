import type { CreateViewNode } from "../ast/ddl-nodes.ts"
import { compileDDL } from "../builder/ddl/db.ts"
import { runInTransaction } from "../driver/transaction.ts"
import type { Driver } from "../driver/types.ts"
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
  foreignKeyDef,
  renameConstraints,
  renameReferences,
  viewNode,
  withoutCheckNames,
} from "./live-sql.ts"
import { nameConstraints, noteRenamed } from "./live-tables.ts"
import type { Entry, LiveConstraint, LiveIndex, LiveTable } from "./live-tables.ts"
import { readLiveTriggers } from "./live-triggers.ts"
import type { LiveSchema } from "./live.ts"
import { renamingOf, restoreNames, SAME_NAMES, shapeOfLive, shapeOfTables } from "./renames.ts"
import type { Names } from "./renames.ts"
import { MigrationRequiresDriverError } from "./runner.ts"

const PREFIX = "__sumak_t_"

class RolledBack extends Error {}

interface MssqlState {
  tables: Map<string, LiveTable>
  views: Map<string, string>
}

const text = (v: unknown): string => (v === null || v === undefined ? "" : String(v))

function typeText(r: {
  type_name: unknown
  max_length: unknown
  precision: unknown
  scale: unknown
  is_identity: unknown
}): string {
  const t = text(r.type_name)
  const length = Number(r.max_length)
  let out: string
  switch (t) {
    case "varchar":
    case "char":
    case "varbinary":
    case "binary":
      out = `${t}(${length === -1 ? "max" : length})`
      break
    case "nvarchar":
    case "nchar":
      out = `${t}(${length === -1 ? "max" : length / 2})`
      break
    case "decimal":
    case "numeric":
      out = `${t}(${r.precision},${r.scale})`
      break
    case "datetime2":
    case "datetimeoffset":
    case "time":
      out = `${t}(${r.scale})`
      break
    default:
      out = t
  }
  return r.is_identity ? `${out} identity` : out
}

async function inOrder(
  driver: Driver,
  queries: [string, unknown[]][],
): Promise<Record<string, unknown>[][]> {
  const out: Record<string, unknown>[][] = []
  for (const [sql, params] of queries) out.push(await driver.query(sql, params))
  return out
}

/** SQL Server stores an expression with every column in brackets; a part of a longer name is none. */
const STORED_TOKEN = /'(?:[^']|'')*'|\[(?:[^\]]|\]\])*\]/g

const inBrackets = (sql: string, rename: (column: string) => string): string =>
  sql.replace(STORED_TOKEN, (token, at: number) => {
    if (!token.startsWith("[")) return token
    if (sql[at - 1] === "." || /^\s*[.(]/.test(sql.slice(at + token.length))) return token
    return quoteIdentifier(rename(token.slice(1, -1).replaceAll("]]", "]")), "mssql")
  })

/** The tables and views of a schema, each table and column under the name `renamed` gives it. */
async function readState(
  driver: Driver,
  schema: string,
  renamed: Names = SAME_NAMES,
): Promise<MssqlState> {
  const own = `s.name = @p0 AND t.is_ms_shipped = 0 AND t.name <> '${HISTORY_TABLE}'`
  const [columnRows, keyRows, checkRows, fkRows, indexRows, viewRows] = await inOrder(driver, [
    [
      `SELECT t.name AS tbl, c.name AS name, ty.name AS type_name, c.max_length, c.precision, c.scale,
              c.is_nullable, c.is_identity, dc.definition AS dflt,
              CASE WHEN c.is_computed = 1 THEN NULL ELSE c.collation_name END AS collation,
              CAST(DATABASEPROPERTYEX(DB_NAME(), 'Collation') AS nvarchar(128)) AS default_collation
         FROM sys.tables t
         JOIN sys.schemas s ON s.schema_id = t.schema_id
         JOIN sys.columns c ON c.object_id = t.object_id
         JOIN sys.types ty ON ty.user_type_id = c.user_type_id
         LEFT JOIN sys.default_constraints dc
           ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
        WHERE ${own}
        ORDER BY t.name, c.column_id`,
      [schema],
    ],
    [
      `SELECT t.name AS tbl, kc.name AS name, kc.type AS kind, col.name AS col, ic.key_ordinal AS ord
         FROM sys.key_constraints kc
         JOIN sys.tables t ON t.object_id = kc.parent_object_id
         JOIN sys.schemas s ON s.schema_id = t.schema_id
         JOIN sys.index_columns ic
           ON ic.object_id = kc.parent_object_id AND ic.index_id = kc.unique_index_id
          AND ic.is_included_column = 0
         JOIN sys.columns col ON col.object_id = ic.object_id AND col.column_id = ic.column_id
        WHERE ${own}
        ORDER BY t.name, kc.name, ic.key_ordinal`,
      [schema],
    ],
    [
      `SELECT t.name AS tbl, cc.name AS name, cc.definition AS def
         FROM sys.check_constraints cc
         JOIN sys.tables t ON t.object_id = cc.parent_object_id
         JOIN sys.schemas s ON s.schema_id = t.schema_id
        WHERE ${own}
        ORDER BY t.name, cc.name`,
      [schema],
    ],
    [
      `SELECT t.name AS tbl, fk.name AS name, rt.name AS ref_table,
              fk.delete_referential_action_desc AS on_delete,
              fk.update_referential_action_desc AS on_update,
              pc.name AS col, rc.name AS ref_col
         FROM sys.foreign_keys fk
         JOIN sys.tables t ON t.object_id = fk.parent_object_id
         JOIN sys.schemas s ON s.schema_id = t.schema_id
         JOIN sys.tables rt ON rt.object_id = fk.referenced_object_id
         JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
         JOIN sys.columns pc
           ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
         JOIN sys.columns rc
           ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
        WHERE ${own}
        ORDER BY t.name, fk.name, fkc.constraint_column_id`,
      [schema],
    ],
    [
      `SELECT t.name AS tbl, i.name AS name, i.is_unique, i.type_desc, i.filter_definition AS pred,
              col.name AS col, ic.is_descending_key AS descending
         FROM sys.indexes i
         JOIN sys.tables t ON t.object_id = i.object_id
         JOIN sys.schemas s ON s.schema_id = t.schema_id
         JOIN sys.index_columns ic
           ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
         JOIN sys.columns col ON col.object_id = ic.object_id AND col.column_id = ic.column_id
        WHERE ${own} AND i.is_primary_key = 0 AND i.is_unique_constraint = 0 AND i.type > 0
        ORDER BY t.name, i.name, ic.key_ordinal`,
      [schema],
    ],
    [
      `SELECT v.name AS name, m.definition AS def
         FROM sys.views v
         JOIN sys.schemas s ON s.schema_id = v.schema_id
         JOIN sys.sql_modules m ON m.object_id = v.object_id
        WHERE s.name = @p0 AND v.is_ms_shipped = 0
        ORDER BY v.name`,
      [schema],
    ],
  ])

  const tables = new Map<string, LiveTable>()
  const get = (read: unknown): LiveTable => {
    const name = renamed.table(text(read))
    let t = tables.get(name)
    if (!t) {
      t = { name, columns: [], constraints: [], indexes: [] }
      tables.set(name, t)
    }
    return t
  }
  for (const r of columnRows as Record<string, unknown>[]) {
    const column: LiveColumn = {
      name: renamed.column(text(r.tbl), text(r.name)),
      type: typeText(r as Parameters<typeof typeText>[0]),
      notNull: !r.is_nullable,
      ...(r.dflt === null || r.dflt === undefined ? {} : { default: text(r.dflt) }),
      ...(r.collation === null || r.collation === undefined
        ? {}
        : { collation: text(r.collation), defaultCollation: text(r.default_collation) }),
    }
    get(r.tbl).columns.push(column)
  }
  const grouped = new Map<string, LiveConstraint>()
  for (const r of keyRows as Record<string, unknown>[]) {
    const key = `${text(r.tbl)}\u0000${text(r.name)}`
    let c = grouped.get(key)
    if (!c) {
      c = {
        name: text(r.name),
        kind: text(r.kind) === "PK" ? "p" : "u",
        def: "",
        columns: [],
        refColumns: [],
      }
      grouped.set(key, c)
      get(r.tbl).constraints.push(c)
    }
    c.columns.push(renamed.column(text(r.tbl), text(r.col)))
    c.def = `${c.kind === "p" ? "PRIMARY KEY" : "UNIQUE"} (${c.columns.join(",")})`
  }
  for (const r of checkRows as Record<string, unknown>[]) {
    get(r.tbl).constraints.push({
      name: text(r.name),
      kind: "c",
      def: `CHECK ${inBrackets(text(r.def), (c) => renamed.column(text(r.tbl), c))}`,
      columns: [],
      refColumns: [],
    })
  }
  const fkRules = new Map<LiveConstraint, [string, string]>()
  for (const r of fkRows as Record<string, unknown>[]) {
    const key = `fk\u0000${text(r.tbl)}\u0000${text(r.name)}`
    let c = grouped.get(key)
    if (!c) {
      c = {
        name: text(r.name),
        kind: "f",
        def: "",
        columns: [],
        refTable: renamed.table(text(r.ref_table)),
        refColumns: [],
      }
      grouped.set(key, c)
      fkRules.set(c, [text(r.on_delete), text(r.on_update)])
      get(r.tbl).constraints.push(c)
    }
    c.columns.push(renamed.column(text(r.tbl), text(r.col)))
    c.refColumns.push(renamed.column(text(r.ref_table), text(r.ref_col)))
    const [onDelete, onUpdate] = fkRules.get(c)!
    c.def = foreignKeyDef(c.columns, c.refTable!, c.refColumns, onDelete, onUpdate)
  }
  const indexes = new Map<string, LiveIndex & { parts: string[][] }>()
  for (const r of indexRows as Record<string, unknown>[]) {
    const key = `${text(r.tbl)}\u0000${text(r.name)}`
    let i = indexes.get(key)
    if (!i) {
      const method = text(r.type_desc).toLowerCase()
      i = {
        name: text(r.name),
        unique: Boolean(r.is_unique),
        method: method === "nonclustered" ? "btree" : method,
        tail: "",
        ...(r.pred === null || r.pred === undefined
          ? {}
          : { predicate: inBrackets(text(r.pred), (c) => renamed.column(text(r.tbl), c)) }),
        columns: [],
        parts: [],
      }
      indexes.set(key, i)
      get(r.tbl).indexes.push(i)
    }
    const column = renamed.column(text(r.tbl), text(r.col))
    i.columns.push(column)
    i.parts.push([column, r.descending ? "desc" : "asc"])
    i.tail = JSON.stringify([i.method, i.parts, i.predicate ?? ""])
  }
  return {
    tables,
    views: new Map((viewRows as Record<string, unknown>[]).map((r) => [text(r.name), text(r.def)])),
  }
}

const unprefix = (s: string): string => s.replaceAll(PREFIX, "")

function strip(t: LiveTable, name: string): LiveTable {
  return {
    name,
    columns: t.columns,
    constraints: t.constraints.map((c) => ({
      ...c,
      name: unprefix(c.name),
      def: unprefix(c.def),
      ...(c.refTable === undefined ? {} : { refTable: unprefix(c.refTable) }),
    })),
    indexes: t.indexes,
  }
}

const flat = (sql: string): string =>
  sql
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^CREATE (?:OR ALTER )?VIEW /i, "CREATE VIEW ")

export async function readLiveMssql(
  db: MigrationDb,
  desired: SchemaLike,
  schema: string,
  excluded: (name: string) => boolean,
  renames?: DiffOptions["renames"],
): Promise<LiveSchema> {
  const driver = db.driverOrNull()
  if (!driver) throw new MigrationRequiresDriverError("readLiveSchema")
  const spec = splitSchema(desired)
  const managed: ReadonlySet<SchemaKind> = isSchema(desired) ? managedKinds(desired) : new Set()
  const desiredTables = normalizeSchema(spec.tables)

  let counter = 0
  const nextId = (): string => `__sumak_${counter++}`
  const entriesByTable = new Map<string, Entry[]>()
  const scratchTables: Record<string, NormalizedTable> = {}
  const prefixed = (name: string): string => (name in desiredTables ? PREFIX + name : name)
  for (const [name, t] of Object.entries(desiredTables)) {
    const { scratch, entries } = nameConstraints(t.constraints, nextId)
    entriesByTable.set(name, entries)
    scratchTables[PREFIX + name] = {
      ...t,
      columns: renameReferences(withoutCheckNames(t.columns), prefixed),
      ...(scratch ? { constraints: renameConstraints(scratch, (n) => PREFIX + n, prefixed) } : {}),
    }
  }

  let result: LiveSchema | undefined
  try {
    await runInTransaction(driver, "mssql", async (tx) => {
      const all = await readState(tx, schema)
      const live: MssqlState = {
        tables: new Map([...all.tables].filter(([name]) => !excluded(name))),
        views: new Map([...all.views].filter(([name]) => !excluded(name))),
      }
      const wantsViews = managed.has("views")
      if (live.tables.size === 0 && (!wantsViews || live.views.size === 0)) {
        result = { before: {}, removals: [], warnings: [] }
        throw new RolledBack()
      }
      const renaming = renamingOf(
        renames,
        shapeOfLive(live.tables, excluded),
        shapeOfTables(desiredTables),
      )
      for (const node of diffSchemas({}, scratchTables)) {
        const step = compileDDL(db, node)
        await tx.execute(step.sql, step.params)
      }
      const both = await readState(tx, schema, renaming.forward)
      const liveTables = new Map<string, LiveTable>()
      const scratch = new Map<string, LiveTable>()
      for (const [name, t] of both.tables) {
        if (name.startsWith(PREFIX))
          scratch.set(name.slice(PREFIX.length), strip(t, name.slice(PREFIX.length)))
        else if (!excluded(name)) liveTables.set(name, t)
      }

      noteRenamed(liveTables, renaming)
      const out: Outcome = { removals: [], warnings: [] }
      const tables = composeTables(
        desiredTables,
        entriesByTable,
        liveTables,
        scratch,
        out,
        "mssql",
        excluded,
      )

      const views: Record<string, CreateViewNode> = {}
      if (wantsViews) {
        for (const [name, definition] of live.views) {
          const user = spec.views[name]
          const printed = user ? compileDDL(db, { ...user }) : undefined
          if (
            user &&
            printed &&
            printed.params.length === 0 &&
            flat(printed.sql) === flat(definition)
          ) {
            views[name] = user
          } else {
            views[name] = viewNode(name, definition, user)
            if (!user) out.removals.push(`view ${name}`)
          }
        }
      }
      const triggers = managed.has("triggers")
        ? await readLiveTriggers({
            db,
            driver: tx,
            dialect: "mssql",
            namespace: schema,
            declared: spec.triggers,
            tables: desiredTables,
            excluded,
            renaming,
            out,
          })
        : []
      result = {
        before: brandedSchema(restoreNames(tables, renaming), views, triggers),
        removals: out.removals,
        warnings: out.warnings,
      }
      throw new RolledBack()
    })
  } catch (err) {
    if (!(err instanceof RolledBack)) throw err
  }
  return result!
}
