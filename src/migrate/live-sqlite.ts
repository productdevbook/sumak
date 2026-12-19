import { compileDDL } from "../builder/ddl/db.ts"
import { runInTransaction } from "../driver/transaction.ts"
import type { Driver } from "../driver/types.ts"
import { introspectSqlite } from "../introspect/sqlite.ts"
import type { IntrospectedTable } from "../introspect/types.ts"
import { ColumnBuilder } from "../schema/column.ts"
import type { IndexDef, NormalizedTable, TableConstraints } from "../schema/table.ts"
import type { MigrationDb } from "./db.ts"
import { diffSchemas, markLive, normalizeSchema, splitSchema } from "./diff.ts"
import type { SchemaLike } from "./diff.ts"
import { liveBuilder, mergedColumn, same } from "./live-shared.ts"
import type { LiveColumn, Outcome } from "./live-shared.ts"
import type { LiveSchema } from "./live.ts"
import { MigrationRequiresDriverError } from "./runner.ts"

const PREFIX = "__sumak_scratch_"

class RolledBack extends Error {}

interface SqliteTable {
  name: string
  columns: LiveColumn[]
  intro: IntrospectedTable
}

interface SqliteState {
  tables: Map<string, SqliteTable>
  indexSql: Map<string, string>
}

const norm = (s: string): string => s.trim().replace(/\s+/g, " ")

async function readState(driver: Driver): Promise<SqliteState> {
  const intro = await introspectSqlite(driver)
  const tables = new Map<string, SqliteTable>()
  for (const t of intro.tables) {
    const rows = (await driver.query(
      `PRAGMA table_info("${t.name.replaceAll('"', '""')}")`,
      [],
    )) as {
      name: string
      type: string
      notnull: number
      dflt_value: string | null
    }[]
    tables.set(t.name, {
      name: t.name,
      columns: rows.map((r) => ({
        name: r.name,
        type: norm(r.type).toLowerCase(),
        notNull: r.notnull === 1,
        ...(r.dflt_value === null ? {} : { default: r.dflt_value }),
      })),
      intro: t,
    })
  }
  const indexRows = (await driver.query(
    `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL`,
    [],
  )) as { name: string; sql: string }[]
  return {
    tables,
    indexSql: new Map(indexRows.map((r) => [r.name, norm(r.sql)])),
  }
}

function constraintSignature(t: IntrospectedTable, strip: (s: string) => string): unknown {
  const uniques = t.columns.filter((c) => c.isUnique).map((c) => [c.name])
  for (const u of t.constraints?.uniques ?? []) uniques.push([...u.columns])
  const fks = t.columns
    .filter((c) => c.references)
    .map((c) => ({
      columns: [c.name],
      table: strip(c.references!.table),
      to: [c.references!.column],
      onDelete: c.references!.onDelete,
      onUpdate: c.references!.onUpdate,
    }))
  for (const f of t.constraints?.foreignKeys ?? []) {
    fks.push({
      columns: [...f.columns],
      table: strip(f.references.table),
      to: [...f.references.columns],
      onDelete: f.onDelete,
      onUpdate: f.onUpdate,
    })
  }
  const pk =
    t.constraints?.primaryKey?.columns ?? t.columns.filter((c) => c.isPrimaryKey).map((c) => c.name)
  return {
    pk: [...pk],
    uniques: uniques.map((u) => u.join(",")).sort(),
    fks: fks.map((f) => JSON.stringify(f)).sort(),
    checks: (t.constraints?.checks ?? []).map((c) => norm(c.expression)).sort(),
  }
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
    out[PREFIX + name] = {
      columns,
      ...(constraints ? { constraints } : {}),
      ...(t.indexes ? { indexes: t.indexes.map((i) => ({ ...i, name: PREFIX + i.name })) } : {}),
    }
  }
  return out
}

function liveIndex(name: string, intro: IntrospectedTable): IndexDef {
  const idx = intro.indexes?.find((i) => i.name === name)
  return markLive({
    name,
    columns: (idx?.columns ?? []).filter((c): c is string => typeof c === "string"),
    ...(idx?.unique ? { unique: true } : {}),
  })
}

export async function readLiveSqlite(db: MigrationDb, desired: SchemaLike): Promise<LiveSchema> {
  const driver = db.driverOrNull()
  if (!driver) throw new MigrationRequiresDriverError("readLiveSchema")
  const spec = splitSchema(desired)
  const desiredTables = normalizeSchema(spec.tables)
  const strip = (s: string): string => s.replaceAll(PREFIX, "")

  let result: LiveSchema | undefined
  try {
    await runInTransaction(driver, "sqlite", async (tx) => {
      const all = await readState(tx)
      if (all.tables.size === 0) {
        result = { before: {}, removals: [], warnings: [] }
        throw new RolledBack()
      }
      for (const node of diffSchemas({}, scratchTables(desiredTables))) {
        const step = compileDDL(db, node)
        await tx.execute(step.sql, step.params)
      }
      const both = await readState(tx)
      const live: SqliteState = { tables: new Map(), indexSql: new Map() }
      const scratch: SqliteState = { tables: new Map(), indexSql: new Map() }
      for (const [name, t] of both.tables) {
        if (name.startsWith(PREFIX)) scratch.tables.set(strip(name), t)
        else live.tables.set(name, t)
      }
      for (const [name, sql] of both.indexSql) {
        if (name.startsWith(PREFIX)) scratch.indexSql.set(strip(name), strip(sql))
        else live.indexSql.set(name, sql)
      }
      result = compose(desiredTables, live, scratch, strip)
      throw new RolledBack()
    })
  } catch (err) {
    if (!(err instanceof RolledBack)) throw err
  }
  return result!
}

function compose(
  desired: Record<string, NormalizedTable>,
  live: SqliteState,
  scratch: SqliteState,
  strip: (s: string) => string,
): LiveSchema {
  const out: Outcome = { removals: [], warnings: [] }
  const tables: Record<string, NormalizedTable> = {}
  for (const [name, l] of live.tables) {
    const user = desired[name]
    if (!user) {
      out.removals.push(`table ${name}`)
      tables[name] = {
        columns: Object.fromEntries(l.columns.map((c) => [c.name, liveBuilder(c)])),
        indexes: (l.intro.indexes ?? []).map((i) => liveIndex(i.name, l.intro)),
      }
      continue
    }
    const s = scratch.tables.get(name)
    const columns: NormalizedTable["columns"] = {}
    for (const [cname, builder] of Object.entries(user.columns)) {
      const lc = l.columns.find((c) => c.name === cname)
      if (!lc) continue
      const sc = s?.columns.find((c) => c.name === cname)
      if (sc && lc.type !== sc.type && lc.type === builder._def.dataType.toLowerCase()) {
        out.warnings.push(
          `${name}.${cname}: declared as ${lc.type}, which SQLite reads with a different affinity than the ${sc.type} the schema now creates; SQLite cannot alter a column type, recreate the table to change it`,
        )
      }
      columns[cname] = sc ? mergedColumn(builder, lc, sc) : builder
    }
    for (const lc of l.columns) {
      if (Object.hasOwn(user.columns, lc.name)) continue
      columns[lc.name] = liveBuilder(lc)
      out.removals.push(`column ${name}.${lc.name}`)
    }
    if (s && !same(constraintSignature(l.intro, strip), constraintSignature(s.intro, strip))) {
      out.warnings.push(
        `${name}: its constraints differ from the schema; SQLite cannot alter constraints of an existing table, recreate the table to change them`,
      )
    }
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
    tables[name] = {
      columns,
      ...(user.constraints ? { constraints: user.constraints } : {}),
      indexes,
      ...(user.comment === undefined ? {} : { comment: user.comment }),
    }
  }
  return { before: tables, removals: out.removals, warnings: out.warnings }
}
