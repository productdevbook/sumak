import type { Driver } from "../driver/types.ts"
import { HISTORY_TABLE } from "../migrate/history-table.ts"
import { quoteStringLiteral } from "../utils/security.ts"
import { buildConstraints } from "./keys.ts"
import type { KeyedForeignKey } from "./keys.ts"
import { ownType } from "./own-type.ts"
import { stripOuterParens } from "./parens.ts"
import { introspectTriggers } from "./triggers.ts"
import type {
  IntrospectedColumn,
  IntrospectedIndex,
  IntrospectedIndexColumn,
  IntrospectedSchema,
  IntrospectedTable,
} from "./types.ts"

/**
 * Read a MySQL database's schema from the driver, normalised to the
 * shared {@link IntrospectedSchema} shape.
 *
 * Queries `information_schema.tables`, `columns`, `key_column_usage`,
 * `referential_constraints`, `table_constraints`, `check_constraints`,
 * `statistics` (for indexes) and `triggers`. MySQL reports PRIMARY/UNIQUE on the
 * column rows too (via COLUMN_KEY = 'PRI' / 'UNI'), so single-column
 * key detection is slightly cheaper than on PG — but composite keys
 * and CHECKs still round-trip via the table-level catalog.
 *
 * `database` defaults to the current `DATABASE()` — i.e. whichever
 * schema the driver is currently pointed at.
 */
function lowerKeys(rows: readonly unknown[]): unknown[] {
  return rows.map((row) =>
    Object.fromEntries(Object.entries(row as object).map(([k, v]) => [k.toLowerCase(), v])),
  )
}

export async function introspectMysql(
  driver: Driver,
  options: { database?: string } = {},
): Promise<IntrospectedSchema> {
  const database = options.database

  const dbClause = database ? `AND table_schema = ?` : `AND table_schema = DATABASE()`
  const params = database ? [database] : []

  const tables = lowerKeys(
    await driver.query(
      `SELECT table_name, table_collation
       FROM information_schema.tables
       WHERE table_type = 'BASE TABLE' AND table_name <> '${HISTORY_TABLE}' ${dbClause}
       ORDER BY table_name`,
      params,
    ),
  ) as { table_name: string; table_collation?: string | null }[]
  const defaultCollations = new Map(tables.map((t) => [t.table_name, t.table_collation]))

  const columns = lowerKeys(
    await driver.query(
      `SELECT
       table_name, column_name, is_nullable, data_type, column_type,
       column_default, column_key, extra, generation_expression, collation_name
     FROM information_schema.columns
     WHERE 1=1 ${dbClause}
     ORDER BY table_name, ordinal_position`,
      params,
    ),
  ) as {
    table_name: string
    column_name: string
    is_nullable: "YES" | "NO"
    data_type: string
    column_type: string
    column_default: string | null
    column_key: "" | "PRI" | "UNI" | "MUL"
    extra: string
    generation_expression?: string | null
    collation_name?: string | null
  }[]
  const mariadb = await isMariadb(driver)
  const catalogText = (text: string): string => (mariadb ? text : unescaped(text))
  const warnings: string[] = []

  const fks = lowerKeys(
    await driver.query(
      `SELECT
       kcu.table_name            AS from_table,
       kcu.column_name           AS from_column,
       kcu.constraint_name       AS constraint_name,
       kcu.ordinal_position      AS ordinal_position,
       kcu.referenced_table_name AS to_table,
       kcu.referenced_column_name AS to_column,
       rc.delete_rule            AS on_delete,
       rc.update_rule            AS on_update
     FROM information_schema.key_column_usage kcu
     JOIN information_schema.referential_constraints rc
       ON rc.constraint_name   = kcu.constraint_name
      AND rc.constraint_schema = kcu.constraint_schema
      AND rc.table_name        = kcu.table_name
     WHERE kcu.referenced_table_name IS NOT NULL ${dbClause.replace(/table_schema/g, "kcu.table_schema")}
     ORDER BY kcu.table_name, kcu.constraint_name, kcu.ordinal_position`,
      params,
    ),
  ) as {
    from_table: string
    from_column: string
    constraint_name: string
    ordinal_position: number
    to_table: string
    to_column: string
    on_delete: string
    on_update: string
  }[]
  const fkGroups = new Map<string, Map<string, KeyedForeignKey>>()
  for (const r of fks) {
    if (!fkGroups.has(r.from_table)) fkGroups.set(r.from_table, new Map())
    const byName = fkGroups.get(r.from_table)!
    let g = byName.get(r.constraint_name)
    if (!g) {
      g = {
        name: r.constraint_name,
        columns: [],
        references: { table: r.to_table, columns: [] },
        onDelete: r.on_delete,
        onUpdate: r.on_update,
      }
      byName.set(r.constraint_name, g)
    }
    g.columns.push(r.from_column)
    g.references.columns.push(r.to_column)
  }

  // Primary-key and UNIQUE constraints — group columns by constraint
  // name so composite keys round-trip. PRIMARY is always named PRIMARY
  // in MySQL; UNIQUE constraints get their explicit names.
  const keyRows = lowerKeys(
    await driver.query(
      `SELECT tc.table_name, tc.constraint_name, tc.constraint_type, kcu.column_name, kcu.ordinal_position
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON kcu.constraint_name   = tc.constraint_name
        AND kcu.constraint_schema = tc.constraint_schema
        AND kcu.table_name        = tc.table_name
       WHERE tc.constraint_type IN ('PRIMARY KEY', 'UNIQUE')
         ${dbClause.replace(/table_schema/g, "tc.table_schema")}
       ORDER BY tc.table_name, tc.constraint_name, kcu.ordinal_position`,
      params,
    ),
  ) as {
    table_name: string
    constraint_name: string
    constraint_type: "PRIMARY KEY" | "UNIQUE"
    column_name: string
    ordinal_position: number
  }[]
  const pkByTable = new Map<string, { name: string; columns: string[] }>()
  const uqGroups = new Map<string, Map<string, string[]>>()
  const pkGroups = new Map<string, string[]>()
  for (const r of keyRows) {
    if (r.constraint_type === "PRIMARY KEY") {
      if (!pkGroups.has(r.table_name)) pkGroups.set(r.table_name, [])
      pkGroups.get(r.table_name)!.push(r.column_name)
      pkByTable.set(r.table_name, { name: r.constraint_name, columns: pkGroups.get(r.table_name)! })
    } else {
      if (!uqGroups.has(r.table_name)) uqGroups.set(r.table_name, new Map())
      const byName = uqGroups.get(r.table_name)!
      if (!byName.has(r.constraint_name)) byName.set(r.constraint_name, [])
      byName.get(r.constraint_name)!.push(r.column_name)
    }
  }
  // CHECK constraints landed in 8.0.16 via
  // information_schema.check_constraints. On older versions this SELECT
  // will fail — we swallow the error so the rest of introspection still
  // succeeds, and simply report no CHECKs.
  const checksByTable = new Map<string, Array<{ name: string; expression: string }>>()
  const jsonColumns = new Set<string>()
  try {
    const checkRows = lowerKeys(
      await driver.query(
        `SELECT cc.constraint_name, cc.check_clause, tc.table_name${mariadb ? ", cc.level" : ""}
         FROM information_schema.check_constraints cc
         JOIN information_schema.table_constraints tc
           ON tc.constraint_name   = cc.constraint_name
          AND tc.constraint_schema = cc.constraint_schema${mariadb ? " AND tc.table_name = cc.table_name" : ""}
         WHERE tc.constraint_type = 'CHECK'
           ${dbClause.replace(/table_schema/g, "tc.table_schema")}
         ORDER BY tc.table_name, cc.constraint_name`,
        params,
      ),
    ) as { constraint_name: string; check_clause: string; table_name: string; level?: string }[]
    for (const r of checkRows) {
      if (r.level === "Column") {
        if (isJsonCheck(r.check_clause)) jsonColumns.add(`${r.table_name}.${r.constraint_name}`)
        else {
          warnings.push(
            `check on column "${r.table_name}.${r.constraint_name}" is left out: MariaDB keeps a column-level CHECK inside its column, where a migration does not compare it`,
          )
        }
        continue
      }
      if (!checksByTable.has(r.table_name)) checksByTable.set(r.table_name, [])
      checksByTable.get(r.table_name)!.push({
        name: r.constraint_name,
        expression: unwrapped(catalogText(r.check_clause)),
      })
    }
  } catch {
    // check_constraints view missing (MySQL < 8.0.16 / older MariaDB).
  }

  // A UNIQUE constraint is its index. One that a UNIQUE constraint can say (whole columns,
  // ascending) round-trips through `constraints`; every other index is listed. The index MySQL
  // makes for a foreign key has the key's name and is left out.
  const indexRows = lowerKeys(
    await driver.query(
      `SELECT s.*
       FROM information_schema.statistics s
       WHERE s.index_name <> 'PRIMARY'
         ${dbClause.replace(/table_schema/g, "s.table_schema")}
       ORDER BY s.table_name, s.index_name, s.seq_in_index`,
      params,
    ),
  ) as {
    table_name: string
    index_name: string
    column_name: string | null
    seq_in_index: number
    non_unique: 0 | 1
    index_type: string
    collation?: string | null
    sub_part?: number | string | null
    expression?: string | null
  }[]
  const indexParts = new Map<string, typeof indexRows>()
  for (const r of indexRows) {
    const key = `${r.table_name}\0${r.index_name}`
    indexParts.set(key, [...(indexParts.get(key) ?? []), r])
  }
  const indexesByTable = new Map<string, IntrospectedIndex[]>()
  for (const parts of indexParts.values()) {
    const { table_name: table, index_name: name, non_unique, index_type } = parts[0]!
    const columns = parts.map((r): string | IntrospectedIndexColumn => {
      const options = {
        ...(r.collation === "D" ? { direction: "desc" as const } : {}),
        ...(r.sub_part === null || r.sub_part === undefined ? {} : { prefix: Number(r.sub_part) }),
      }
      if (r.expression !== null && r.expression !== undefined && !r.column_name) {
        return { expression: unwrapped(catalogText(r.expression)), ...options }
      }
      return Object.keys(options).length === 0
        ? r.column_name!
        : { column: r.column_name!, ...options }
    })
    const plain = columns.every((c) => typeof c === "string")
    const constraint = uqGroups.get(table)
    if (constraint?.has(name) && plain) continue
    constraint?.delete(name)
    const fk = fkGroups.get(table)?.get(name)
    if (fk !== undefined && plain && fk.columns.join() === columns.join()) continue
    const method = (index_type ?? "BTREE").toUpperCase()
    if (!indexesByTable.has(table)) indexesByTable.set(table, [])
    indexesByTable.get(table)!.push({
      name,
      columns,
      unique: Number(non_unique) === 0,
      ...(method === "BTREE" ? {} : { using: method.toLowerCase() }),
      ...(method === "BTREE" || method === "HASH"
        ? {}
        : { undeclarable: `it is a ${method} index` }),
    })
  }

  const byTable = new Map<string, IntrospectedColumn[]>()
  for (const row of columns) {
    const extra = row.extra ?? ""
    const isSerial = /auto_increment/i.test(extra)
    const key = `${row.table_name}.${row.column_name}`
    const alone = (columns: readonly string[]): boolean =>
      columns.length === 1 && columns[0] === row.column_name
    const fk = [...(fkGroups.get(row.table_name)?.values() ?? [])].find((f) => alone(f.columns))
    if (isSerial && /\bunsigned\b/i.test(row.column_type)) {
      warnings.push(
        `column "${key}" is ${row.column_type} AUTO_INCREMENT and is written as ${/^bigint/i.test(row.column_type) ? "bigserial() (a signed bigint)" : "serial() (a signed int)"}`,
      )
    }
    const generated = row.generation_expression
    const listed = indexesByTable
      .get(row.table_name)
      ?.some(
        (i) => i.unique && i.columns.length === 1 && columnOf(i.columns[0]!) === row.column_name,
      )
    const col: IntrospectedColumn = {
      name: row.column_name,
      ...(jsonColumns.has(key)
        ? { dataType: "json" }
        : mysqlColumnType(row.data_type, isSerial, row.column_type)),
      ...(row.collation_name &&
      !jsonColumns.has(key) &&
      row.collation_name !== defaultCollations.get(row.table_name)
        ? { collation: row.collation_name }
        : {}),
      ...(/\bon update\b/i.test(extra) ? { onUpdateNow: true } : {}),
      nullable: row.is_nullable === "YES",
      isPrimaryKey: row.column_key === "PRI",
      isUnique:
        (row.column_key === "UNI" && !listed) ||
        [...(uqGroups.get(row.table_name)?.values() ?? [])].some(alone),
      ...(generated
        ? {
            generated: {
              expression: unwrapped(catalogText(generated)),
              stored: /\b(?:stored|persistent)\b/i.test(extra),
            },
          }
        : defaultOf(row.column_default, extra, mariadb)),
      references: fk
        ? {
            table: fk.references.table,
            column: fk.references.columns[0]!,
            onDelete: fk.onDelete,
            onUpdate: fk.onUpdate,
          }
        : undefined,
    }
    if (!byTable.has(row.table_name)) byTable.set(row.table_name, [])
    byTable.get(row.table_name)!.push(col)
  }

  const out: IntrospectedTable[] = tables.map((t) => {
    const name = t.table_name
    const constraints = buildConstraints(
      name,
      pkByTable.get(name),
      uqGroups.get(name),
      checksByTable.get(name),
      fkGroups.get(name),
    )
    const indexes = indexesByTable.get(name)
    const entry: IntrospectedTable = {
      name,
      columns: byTable.get(name) ?? [],
    }
    if (constraints) Object.assign(entry, { constraints })
    if (indexes && indexes.length > 0) {
      ;(entry as { indexes?: readonly IntrospectedIndex[] }).indexes = indexes
    }
    return entry
  })
  const triggers = await introspectTriggers(driver, "mysql", database, warnings)
  return {
    dialect: "mysql",
    tables: out,
    ...(triggers.length > 0 ? { triggers } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

const columnOf = (c: string | IntrospectedIndexColumn): string | undefined =>
  typeof c === "string" ? c : c.column

async function isMariadb(driver: Driver): Promise<boolean> {
  const [row] = await driver.query("SELECT VERSION() AS version", [])
  return /mariadb/i.test(String((row as { version?: unknown } | undefined)?.version ?? ""))
}

/** MySQL 8 stores an expression in its catalog with every quote and backslash escaped once. */
function unescaped(text: string): string {
  return text.replace(/\\(.)/gs, "$1")
}

function isJsonCheck(clause: string): boolean {
  return /^\(*json_valid\(`(?:[^`]|``)*`\)\)*$/i.test(clause.trim())
}

const NOW = /^(?:now|current_timestamp|localtimestamp)(?:\(\d?\))?$/i

/**
 * MySQL reports a literal bare and marks an expression with DEFAULT_GENERATED in `extra`; MariaDB
 * quotes a string literal and writes `NULL` for a column without a default.
 */
function defaultOf(
  raw: string | null | undefined,
  extra: string,
  mariadb: boolean,
): Pick<IntrospectedColumn, "defaultExpression" | "defaultSql"> {
  if (raw === null || raw === undefined) return {}
  const literal = (
    value: string,
  ): Pick<IntrospectedColumn, "defaultExpression" | "defaultSql"> => ({
    defaultExpression: value,
    defaultSql: /^-?\d+(?:\.\d+)?$/.test(value) ? value : quoteStringLiteral(value, "mysql"),
  })
  const expression = (text: string): ReturnType<typeof literal> => {
    if (NOW.test(text)) return { defaultExpression: text, defaultSql: text }
    const body = `(${unwrapped(text)})`
    return { defaultExpression: body, defaultSql: body }
  }
  if (!mariadb) {
    if (/DEFAULT_GENERATED/i.test(extra)) return expression(unescaped(raw))
    return NOW.test(raw) ? { defaultExpression: raw, defaultSql: raw } : literal(raw)
  }
  if (raw === "NULL") return {}
  const quoted = /^'((?:[^'\\]|''|\\.)*)'$/s.exec(raw)
  if (quoted !== null) return literal(unescaped(quoted[1]!.replaceAll("''", "'")))
  return /^-?\d+(?:\.\d+)?$/.test(raw) ? literal(raw) : expression(raw)
}

/** MySQL hands out an expression with or without one pair of parentheses around it. */
const unwrapped = (expr: string): string => stripOuterParens(expr, 1)

type MysqlColumnType = Pick<
  IntrospectedColumn,
  "dataType" | "typeArgs" | "unsigned" | "oneOf" | "customType"
>

/** The values of `enum('a','b')` as MySQL prints `column_type`: a quote is doubled and a backslash is escaped. */
export function parseEnumValues(columnType: string): string[] | undefined {
  const body = /^enum\((.*)\)$/is.exec(columnType.trim())?.[1]
  if (body === undefined) return undefined
  const values: string[] = []
  const item = /'((?:[^'\\]|''|\\.)*)'(?:,|$)/gy
  let at = 0
  for (let m = item.exec(body); m !== null; m = item.exec(body)) {
    values.push(m[1]!.replaceAll("''", "'").replace(/\\(.)/g, "$1"))
    at = item.lastIndex
  }
  return at === body.length && values.length > 0 ? values : undefined
}

const MYSQL_FACTORIES: Readonly<Record<string, string>> = {
  smallint: "smallint",
  int: "integer",
  integer: "integer",
  bigint: "bigint",
  double: "doublePrecision",
  "decimal(10,0)": "numeric",
  text: "text",
  date: "date",
  time: "time",
  json: "json",
  longblob: "bytea",
  "datetime(6)": "timestamp",
}

/** The factory that prints exactly `column_type`, or the type itself. */
function mysqlColumnType(dataType: string, isSerial: boolean, columnType = ""): MysqlColumnType {
  const t = dataType.toLowerCase()
  const full = (columnType === "" ? t : columnType.toLowerCase()).replace(
    /^((?:small|medium|big)?int(?:eger)?|tinyint(?!\(1\))|year)\(\d+\)/,
    "$1",
  )
  if (full === "tinyint(1)") return { dataType: "boolean" }
  if (isSerial && /^int(?:eger)?\b/.test(full)) return { dataType: "serial" }
  if (isSerial && t === "bigint") return { dataType: "bigserial" }
  if (/^(?:tinyint|mediumint)(?: unsigned)?$/.test(full)) {
    return { dataType: t, ...(full.endsWith("unsigned") ? { unsigned: true } : {}) }
  }
  if (full === "year") return { dataType: "year" }
  if (t === "enum") {
    const oneOf = parseEnumValues(columnType)
    if (oneOf !== undefined) return { dataType: "text", oneOf }
  }
  const factory = Object.hasOwn(MYSQL_FACTORIES, full) ? MYSQL_FACTORIES[full] : undefined
  if (factory !== undefined) return { dataType: factory }
  const sized = /^(varchar|char|decimal)\((\d+(?:,\d+)?)\)$/.exec(full)
  if (sized !== null) return { dataType: sized[1]!, typeArgs: sized[2]!.split(",").map(Number) }
  return ownType(t === "datetime" ? "timestamp" : t, full)
}
