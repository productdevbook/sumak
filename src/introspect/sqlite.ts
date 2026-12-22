import type { Driver } from "../driver/types.ts"
import { UnsafeInputError } from "../errors.ts"
import { HISTORY_TABLE } from "../migrate/history-table.ts"
import { collationOf, columnTexts, deferrableKeys, sameNames } from "../migrate/sqlite-text.ts"
import { isTextType, sameCollation } from "../utils/collation.ts"
import { quote as quoteInput } from "../utils/quote.ts"
import { findSearchTables, introspectSearchTables, takeSyncTriggers } from "./fts5.ts"
import { isDefaultName, ownType } from "./own-type.ts"
import type { ReadType } from "./own-type.ts"
import { generatedExpression, indexTerms, namedKeys } from "./sqlite-sql.ts"
import { introspectTriggers } from "./triggers.ts"
import type {
  IntrospectedColumn,
  IntrospectedConstraints,
  IntrospectedIndex,
  IntrospectedIndexColumn,
  IntrospectedSchema,
  IntrospectedTable,
} from "./types.ts"

/**
 * Read a SQLite schema via the `sqlite_master` / `PRAGMA` channels.
 *
 * SQLite's introspection story is pragma-based: there's no
 * `information_schema`. We list tables from `sqlite_master`, then use
 * `PRAGMA table_info(t)` / `table_xinfo(t)` for columns,
 * `PRAGMA foreign_key_list(t)` for FKs, `PRAGMA index_list(t)` +
 * `index_info(t)` for uniques and named indexes. Composite primary
 * keys come from `table_info.pk` > 0. CHECK constraints have no
 * pragma — we parse them from the DDL stored in `sqlite_master.sql`.
 */
export async function introspectSqlite(driver: Driver): Promise<IntrospectedSchema> {
  const tables = (await driver.query(
    `SELECT name, sql FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '${HISTORY_TABLE}'
       ORDER BY name`,
    [],
  )) as { name: string; sql: string | null }[]

  const flags = await tableFlags(driver)
  const out: IntrospectedTable[] = []
  const warnings: string[] = []
  const { found, shadows } = findSearchTables(tables)
  const searchTables = new Set(found.map((t) => t.name))
  for (const t of tables) {
    if (searchTables.has(t.name) || shadows.has(t.name)) continue
    const listedColumns = (await driver.query(`PRAGMA table_xinfo(${quote(t.name)})`, [])) as {
      cid: number
      name: string
      type: string
      notnull: 0 | 1
      dflt_value: string | null
      // 0 = not PK, >0 = position in composite PK (1-based).
      pk: number
      // 1 = hidden column of a virtual table, 2 = VIRTUAL generated column, 3 = STORED one.
      hidden: number
    }[]
    const cols = listedColumns.filter((c) => c.hidden !== 1)
    const named = t.sql ? namedKeys(t.sql) : []
    const nameOf = (kind: "p" | "u" | "f", columns: readonly string[]): { name?: string } => {
      const hit = named.find(
        (k) =>
          k.kind === kind &&
          k.columns.length === columns.length &&
          k.columns.every((c, i) => c.toLowerCase() === columns[i]!.toLowerCase()),
      )
      return hit === undefined ? {} : { name: hit.name }
    }
    const fks = (await driver.query(`PRAGMA foreign_key_list(${quote(t.name)})`, [])) as {
      id: number
      seq: number
      table: string
      from: string
      // null when the clause names no column: the parent's primary key.
      to: string | null
      on_update: string
      on_delete: string
      match: string
    }[]
    const listed = (await driver.query(`PRAGMA index_list(${quote(t.name)})`, [])) as {
      seq: number
      name: string
      unique: 0 | 1
      // 'c' = user CREATE INDEX, 'u' = UNIQUE constraint-backed,
      // 'pk' = implicit PK index.
      origin: "c" | "u" | "pk"
      partial: 0 | 1
    }[]
    const indexRows = [...listed].sort((x, y) => (x.name < y.name ? -1 : 1))

    // Walk each index row, fetch its columns, and bucket:
    //  - origin === 'u' + 1 column → column-level isUnique
    //  - origin === 'u' + N cols   → composite unique constraint
    //  - origin === 'c'            → named index (possibly unique)
    //  - origin === 'pk'           → implicit PK index (skip; pragma.pk covers it)
    const uniqueSet = new Set<string>()
    const compositeUniques: Array<{ name?: string; columns: string[] }> = []
    const namedIndexes: IntrospectedIndex[] = []
    for (const idx of indexRows) {
      if (idx.origin === "pk") continue
      const info = (await driver.query(`PRAGMA index_info(${quote(idx.name)})`, [])) as {
        seqno: number
        cid: number
        name: string
      }[]
      const colNames = info
        .slice()
        .sort((a, b) => a.seqno - b.seqno)
        .map((r) => r.name)
      if (idx.origin === "u") {
        const { name } = nameOf("u", colNames)
        if (colNames.length === 1) uniqueSet.add(colNames[0]!)
        if (
          colNames.length > 1 ||
          (name !== undefined && !isDefaultName(name, t.name, colNames[0]!, "unique"))
        ) {
          compositeUniques.push({ ...(name === undefined ? {} : { name }), columns: colNames })
        }
      } else {
        namedIndexes.push(await readIndex(driver, idx.name, idx.unique === 1, colNames))
      }
    }

    // Composite PK: if the table has >1 column with pk>0, lift them to
    // a table-level primary key constraint and strip the per-column
    // `isPrimaryKey` — the canonical location is the constraint entry.
    const pkCols = cols
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name)

    // FK grouping by `id` — composite FKs share an id across rows.
    const fkById = new Map<number, (typeof fks)[number][]>()
    for (const fk of fks) {
      if (!fkById.has(fk.id)) fkById.set(fk.id, [])
      fkById.get(fk.id)!.push(fk)
    }
    const fkSingle = new Map<string, (typeof fks)[number] & { to: string }>()
    const compositeFks: Array<{
      name?: string
      columns: readonly string[]
      references: { table: string; columns: readonly string[] }
      onDelete?: string
      onUpdate?: string
      deferrable?: { readonly initiallyDeferred: boolean }
    }> = []
    const deferrals = t.sql ? deferrableKeys(t.sql) : []
    const deferralOf = (
      columns: readonly string[],
    ): { deferrable?: { readonly initiallyDeferred: boolean } } => {
      const deferrable = deferrals.find((k) => sameNames(k.columns, columns))?.deferrable
      return deferrable ? { deferrable } : {}
    }
    for (const group of fkById.values()) {
      const sorted = group.slice().sort((a, b) => a.seq - b.seq)
      const from = sorted.map((g) => g.from)
      const to = sorted.some((g) => g.to === null)
        ? await primaryKeyOf(driver, sorted[0]!.table)
        : sorted.map((g) => g.to!)
      const { name } = nameOf("f", from)
      if (sorted.length === 1) fkSingle.set(from[0]!, { ...sorted[0]!, to: to[0] ?? "rowid" })
      if (
        sorted.length > 1 ||
        (name !== undefined && !isDefaultName(name, t.name, from[0]!, "foreign_key"))
      ) {
        compositeFks.push({
          ...(name === undefined ? {} : { name }),
          columns: from,
          references: { table: sorted[0]!.table, columns: to },
          onDelete: sorted[0]!.on_delete,
          onUpdate: sorted[0]!.on_update,
          ...deferralOf(from),
        })
      }
    }

    // CHECK constraints — not exposed via pragma. Parse the original
    // DDL stored in `sqlite_master.sql`. We pull every `CHECK (...)`
    // clause at top-level (balanced-paren-aware) and associate it with
    // either a column (inline) or the table (trailing). The inline vs.
    // table distinction is lost once in sumak's `IntrospectedConstraints`
    // shape — we surface them all as table-level entries and let the
    // generator apply them at table scope.
    const checks = t.sql ? extractChecks(t.sql) : []

    const texts = columnTexts(t.sql ?? "")
    const collationOfColumn = (c: { name: string; type: string }): { collation?: string } => {
      const collation = collationOf(texts.get(c.name) ?? "")
      if (sameCollation(collation, undefined, "sqlite")) return {}
      if (isTextType(sqliteTypeName(c.type))) return { collation: collation! }
      warnings.push(
        `column "${t.name}.${c.name}": COLLATE ${collation} is left out, because the column is not text`,
      )
      return {}
    }
    const columns: IntrospectedColumn[] = cols.map((c) => {
      const fk = fkSingle.get(c.name)
      const rowidAlias =
        pkCols.length === 1 &&
        c.pk === 1 &&
        c.type.trim().toLowerCase() === "integer" &&
        flags.get(t.name)?.withoutRowid !== true
      const generated = c.hidden === 2 || c.hidden === 3
      return {
        name: c.name,
        ...(rowidAlias ? { dataType: "serial" } : mapSqliteType(c.type)),
        ...collationOfColumn(c),
        nullable: c.notnull === 0,
        isPrimaryKey: pkCols.length === 1 && c.pk === 1,
        isUnique: uniqueSet.has(c.name),
        defaultExpression: c.dflt_value ?? undefined,
        ...(c.dflt_value === null ? {} : { defaultSql: `(${c.dflt_value})` }),
        ...(generated
          ? {
              generated: {
                expression: generatedExpression(t.sql ?? "", c.name) ?? "NULL",
                stored: c.hidden === 3,
              },
            }
          : {}),
        references: fk
          ? {
              table: fk.table,
              column: fk.to,
              onDelete: fk.on_delete,
              onUpdate: fk.on_update,
              ...deferralOf([c.name]),
            }
          : undefined,
      }
    })

    const byColumns = (x: { columns: readonly string[] }, y: typeof x): number =>
      x.columns.join() < y.columns.join() ? -1 : 1
    compositeUniques.sort(byColumns)
    compositeFks.sort(byColumns)
    const constraints: Writable<IntrospectedConstraints> = {}
    if (pkCols.length > 1) constraints.primaryKey = { ...nameOf("p", pkCols), columns: pkCols }
    if (compositeUniques.length > 0) constraints.uniques = compositeUniques
    if (checks.length > 0) constraints.checks = checks
    if (compositeFks.length > 0) constraints.foreignKeys = compositeFks

    const entry: IntrospectedTable = {
      name: t.name,
      columns,
      ...(flags.get(t.name)?.strict ? { strict: true } : {}),
      ...(flags.get(t.name)?.withoutRowid ? { withoutRowid: true } : {}),
    }
    if (Object.keys(constraints).length > 0) {
      ;(entry as { constraints?: IntrospectedConstraints }).constraints = constraints
    }
    if (namedIndexes.length > 0) {
      ;(entry as { indexes?: readonly IntrospectedIndex[] }).indexes = namedIndexes
    }
    out.push(entry)
  }

  const search = introspectSearchTables(found, out, warnings)
  const read = takeSyncTriggers(
    [...out, ...search].sort((x, y) => (x.name < y.name ? -1 : 1)),
    await introspectTriggers(driver, "sqlite", undefined, warnings),
  )
  const { triggers } = read
  return {
    dialect: "sqlite",
    tables: read.tables,
    ...(triggers.length > 0 ? { triggers } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

async function primaryKeyOf(driver: Driver, table: string): Promise<string[]> {
  const rows = (await driver.query(`PRAGMA table_info(${quote(table)})`, [])) as {
    name: string
    pk: number
  }[]
  return rows
    .filter((r) => r.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((r) => r.name)
}

async function readIndex(
  driver: Driver,
  name: string,
  unique: boolean,
  columns: readonly (string | null)[],
): Promise<IntrospectedIndex> {
  const rows = (await driver.query(
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
    [name],
  )) as { sql: string }[]
  const { terms, where } = indexTerms(rows[0]?.sql ?? "")
  return {
    name,
    columns: columns.map((column, i): string | IntrospectedIndexColumn => {
      const term = terms[i]
      const options = {
        ...(term?.desc ? { direction: "desc" as const } : {}),
        ...(term?.collate === undefined ? {} : { collate: term.collate }),
      }
      if (column === null) return { expression: term?.expression ?? "", ...options }
      return Object.keys(options).length === 0 ? column : { column, ...options }
    }),
    unique,
    ...(where === undefined ? {} : { where }),
  }
}

/** `pragma_table_list` has STRICT and WITHOUT ROWID from SQLite 3.37; an older database reads as neither. */
async function tableFlags(
  driver: Driver,
): Promise<Map<string, { strict: boolean; withoutRowid: boolean }>> {
  try {
    const rows = (await driver.query(
      `SELECT name, strict, wr FROM pragma_table_list WHERE schema = 'main' AND type = 'table'`,
      [],
    )) as { name: string; strict: number; wr: number }[]
    return new Map(rows.map((r) => [r.name, { strict: r.strict === 1, withoutRowid: r.wr === 1 }]))
  } catch {
    return new Map()
  }
}

type Writable<T> = { -readonly [K in keyof T]: T[K] }

/**
 * Find all top-level `CHECK (...)` clauses in a CREATE TABLE DDL and
 * return their bodies. Uses a paren-depth scan so expressions with
 * nested parens survive. We skip quoted strings and identifiers so
 * `CHECK` inside a string literal doesn't confuse us.
 *
 * A clause written as `CONSTRAINT nm CHECK (...)` carries its `name`.
 */
function extractChecks(ddl: string): Array<{ name?: string; expression: string }> {
  const out: Array<{ name?: string; expression: string }> = []
  let i = 0
  while (i < ddl.length) {
    const rest = ddl.slice(i)
    const m = /\bCHECK\s*\(/i.exec(rest)
    if (!m) break
    const start = i + m.index + m[0].length
    // Skip if this CHECK sits inside a string/identifier literal.
    if (insideLiteral(ddl, i + m.index)) {
      i = i + m.index + 1
      continue
    }
    let depth = 1
    let j = start
    while (j < ddl.length && depth > 0) {
      const c = ddl[j]!
      if (c === "'" || c === '"' || c === "`") {
        const end = skipLiteral(ddl, j)
        j = end
        continue
      }
      if (c === "(") depth++
      else if (c === ")") depth--
      j++
    }
    if (depth === 0) {
      const named = /\bCONSTRAINT\s+("(?:[^"]|"")+"|\w+)\s*$/i.exec(ddl.slice(0, i + m.index))
      const name = named?.[1]
      out.push({
        ...(name === undefined
          ? {}
          : { name: name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name }),
        expression: ddl.slice(start, j - 1).trim(),
      })
      i = j
    } else {
      break
    }
  }
  return out
}

function insideLiteral(s: string, idx: number): boolean {
  let inStr: string | null = null
  for (let i = 0; i < idx; i++) {
    const c = s[i]!
    if (inStr) {
      if (c === inStr && s[i + 1] === inStr) {
        i++
        continue
      }
      if (c === inStr) inStr = null
    } else if (c === "'" || c === '"' || c === "`") {
      inStr = c
    }
  }
  return inStr !== null
}

function skipLiteral(s: string, start: number): number {
  const quote = s[start]!
  let i = start + 1
  while (i < s.length) {
    const c = s[i]!
    if (c === quote) {
      if (s[i + 1] === quote) {
        i += 2
        continue
      }
      return i + 1
    }
    i++
  }
  return i
}

function quote(name: string): string {
  // PRAGMA names aren't parameter-able. Guard with a strict whitelist.
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new UnsafeInputError(`introspectSqlite: refusing unsafe table name ${quoteInput(name)}`)
  }
  return `"${name}"`
}

const SQLITE_FACTORIES: Readonly<Record<string, string>> = {
  integer: "integer",
  smallint: "smallint",
  bigint: "bigint",
  text: "text",
  boolean: "boolean",
  timestamp: "timestamp",
  timestamptz: "timestamptz",
  date: "date",
  time: "time",
  real: "real",
  "double precision": "doublePrecision",
  blob: "blob",
}

/** The declared type in the spelling the printer uses: lowercase, no space around `(`, `,` and `)`. */
export function sqliteTypeName(declared: string): string {
  return declared
    .trim()
    .replace(/\s+/g, " ")
    .replace(/ ?([(),]) ?/g, "$1")
    .toLowerCase()
}

function mapSqliteType(declared: string): ReadType {
  const type = sqliteTypeName(declared)
  if (Object.hasOwn(SQLITE_FACTORIES, type)) return { dataType: SQLITE_FACTORIES[type]! }
  const sized = /^(varchar|char|numeric)(?:\((\d+(?:,\d+)?)\))?$/.exec(type)
  if (sized !== null && (sized[1] === "numeric" || !sized[2]?.includes(","))) {
    return {
      dataType: sized[1]!,
      ...(sized[2] === undefined ? {} : { typeArgs: sized[2].split(",").map(Number) }),
    }
  }
  if (type === "") return { dataType: "none declared" }
  return ownType(type, type)
}
