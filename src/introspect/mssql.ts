import type { Driver } from "../driver/types.ts"
import { HISTORY_TABLE } from "../migrate/history-table.ts"
import { buildConstraints } from "./keys.ts"
import type { KeyedForeignKey } from "./keys.ts"
import { ownType } from "./own-type.ts"
import type { ReadType } from "./own-type.ts"
import type {
  IntrospectedColumn,
  IntrospectedIndex,
  IntrospectedIndexColumn,
  IntrospectedSchema,
  IntrospectedTable,
} from "./types.ts"

/**
 * Read a SQL Server schema via the INFORMATION_SCHEMA + sys catalog
 * views. MSSQL's SERIAL analog is IDENTITY; we detect it via
 * `sys.columns.is_identity`. Constraints (composite PK/UQ, CHECKs,
 * composite FKs) and named indexes round-trip via the sys catalog.
 */
export async function introspectMssql(
  driver: Driver,
  options: { schema?: string } = {},
): Promise<IntrospectedSchema> {
  const schema = options.schema ?? "dbo"

  const tables = (await driver.query(
    `SELECT TABLE_NAME
       FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_SCHEMA = @p0 AND TABLE_TYPE = 'BASE TABLE' AND TABLE_NAME <> '${HISTORY_TABLE}'
       ORDER BY TABLE_NAME`,
    [schema],
  )) as { TABLE_NAME: string }[]

  const columns = (await driver.query(
    `SELECT
       c.TABLE_NAME, c.COLUMN_NAME, c.IS_NULLABLE, c.DATA_TYPE,
       c.COLUMN_DEFAULT, c.CHARACTER_MAXIMUM_LENGTH, c.DATETIME_PRECISION,
       sc.precision AS type_precision, sc.scale AS type_scale,
       cc.definition AS computed, cc.is_persisted,
       sc.is_identity,
       CAST(ic.seed_value AS varchar(40)) AS seed_value,
       CAST(ic.increment_value AS varchar(40)) AS increment_value
     FROM INFORMATION_SCHEMA.COLUMNS c
     JOIN sys.columns sc
       ON sc.object_id = OBJECT_ID(c.TABLE_SCHEMA + '.' + c.TABLE_NAME)
      AND sc.name = c.COLUMN_NAME
     LEFT JOIN sys.identity_columns ic
       ON ic.object_id = sc.object_id AND ic.column_id = sc.column_id
     LEFT JOIN sys.computed_columns cc
       ON cc.object_id = sc.object_id AND cc.column_id = sc.column_id
     WHERE c.TABLE_SCHEMA = @p0
     ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`,
    [schema],
  )) as {
    TABLE_NAME: string
    COLUMN_NAME: string
    IS_NULLABLE: "YES" | "NO"
    DATA_TYPE: string
    COLUMN_DEFAULT: string | null
    CHARACTER_MAXIMUM_LENGTH?: number | null
    DATETIME_PRECISION?: number | null
    type_precision?: number | null
    type_scale?: number | null
    computed?: string | null
    is_persisted?: boolean | 0 | 1 | null
    is_identity: 0 | 1
    seed_value: string | null
    increment_value: string | null
  }[]

  // Composite PK / UNIQUE — group by constraint name + ordinal_position
  // so multi-column keys come out with their columns in declared order.
  const keyRows = (await driver.query(
    `SELECT tc.TABLE_NAME, tc.CONSTRAINT_NAME, tc.CONSTRAINT_TYPE,
            kcu.COLUMN_NAME, kcu.ORDINAL_POSITION
       FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
       JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
         ON kcu.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
        AND kcu.TABLE_SCHEMA    = tc.TABLE_SCHEMA
       WHERE tc.TABLE_SCHEMA = @p0
         AND tc.CONSTRAINT_TYPE IN ('PRIMARY KEY', 'UNIQUE')
       ORDER BY tc.TABLE_NAME, tc.CONSTRAINT_NAME, kcu.ORDINAL_POSITION`,
    [schema],
  )) as {
    TABLE_NAME: string
    CONSTRAINT_NAME: string
    CONSTRAINT_TYPE: "PRIMARY KEY" | "UNIQUE"
    COLUMN_NAME: string
    ORDINAL_POSITION: number
  }[]
  const pkByTable = new Map<string, { name: string; columns: string[] }>()
  const pkSet = new Set<string>()
  const uqGroups = new Map<string, Map<string, string[]>>()
  const pkAgg = new Map<string, { name: string; columns: string[] }>()
  for (const r of keyRows) {
    if (r.CONSTRAINT_TYPE === "PRIMARY KEY") {
      let g = pkAgg.get(r.TABLE_NAME)
      if (!g) {
        g = { name: r.CONSTRAINT_NAME, columns: [] }
        pkAgg.set(r.TABLE_NAME, g)
      }
      g.columns.push(r.COLUMN_NAME)
      pkSet.add(`${r.TABLE_NAME}.${r.COLUMN_NAME}`)
    } else {
      if (!uqGroups.has(r.TABLE_NAME)) uqGroups.set(r.TABLE_NAME, new Map())
      const byName = uqGroups.get(r.TABLE_NAME)!
      if (!byName.has(r.CONSTRAINT_NAME)) byName.set(r.CONSTRAINT_NAME, [])
      byName.get(r.CONSTRAINT_NAME)!.push(r.COLUMN_NAME)
    }
  }
  for (const [table, g] of pkAgg) pkByTable.set(table, g)
  // CHECK constraints — sys.check_constraints gives us the definition
  // body directly. Joining via sys.objects gets us the parent table.
  const checkRows = (await driver.query(
    `SELECT o.name AS table_name, cc.name AS constraint_name, cc.definition AS def
       FROM sys.check_constraints cc
       JOIN sys.objects o ON o.object_id = cc.parent_object_id
       JOIN sys.schemas s ON s.schema_id = o.schema_id
       WHERE s.name = @p0
       ORDER BY o.name, cc.name`,
    [schema],
  )) as { table_name: string; constraint_name: string; def: string }[]
  const checksByTable = new Map<string, Array<{ name: string; expression: string }>>()
  for (const r of checkRows) {
    if (!checksByTable.has(r.table_name)) checksByTable.set(r.table_name, [])
    checksByTable
      .get(r.table_name)!
      .push({ name: r.constraint_name, expression: stripOuterParens(r.def) })
  }

  // FK columns — grouped by (parent table, constraint name) so composite
  // FKs round-trip with their columns in key_index order.
  const fkRows = (await driver.query(
    `SELECT
       OBJECT_NAME(fk.parent_object_id)          AS from_table,
       fk.name                                   AS constraint_name,
       COL_NAME(fkc.parent_object_id, fkc.parent_column_id)       AS from_column,
       fkc.constraint_column_id                  AS position,
       OBJECT_NAME(fk.referenced_object_id)      AS to_table,
       COL_NAME(fk.referenced_object_id, fkc.referenced_column_id) AS to_column,
       fk.delete_referential_action_desc          AS on_delete,
       fk.update_referential_action_desc          AS on_update
     FROM sys.foreign_keys fk
     JOIN sys.foreign_key_columns fkc
       ON fkc.constraint_object_id = fk.object_id
     WHERE SCHEMA_NAME(fk.schema_id) = @p0
     ORDER BY OBJECT_NAME(fk.parent_object_id), fk.name, fkc.constraint_column_id`,
    [schema],
  )) as {
    from_table: string
    constraint_name: string
    from_column: string
    position: number
    to_table: string
    to_column: string
    on_delete: string
    on_update: string
  }[]
  const fkGroups = new Map<string, Map<string, KeyedForeignKey>>()
  for (const r of fkRows) {
    if (!fkGroups.has(r.from_table)) fkGroups.set(r.from_table, new Map())
    const byName = fkGroups.get(r.from_table)!
    let g = byName.get(r.constraint_name)
    if (!g) {
      g = {
        name: r.constraint_name,
        columns: [],
        references: { table: r.to_table, columns: [] },
        onDelete: r.on_delete.replaceAll("_", " "),
        onUpdate: r.on_update.replaceAll("_", " "),
      }
      byName.set(r.constraint_name, g)
    }
    g.columns.push(r.from_column)
    g.references.columns.push(r.to_column)
  }

  // Named indexes — skip PK/UQ-constraint-backed ones (is_primary_key
  // or is_unique_constraint). Group by index + order columns by key_ordinal
  // so composites come out right.
  const indexRows = (await driver.query(
    `SELECT
       OBJECT_NAME(i.object_id) AS table_name,
       i.name                   AS index_name,
       i.is_unique              AS is_unique,
       i.type_desc              AS type_desc,
       i.has_filter             AS has_filter,
       i.filter_definition      AS filter_definition,
       COL_NAME(ic.object_id, ic.column_id) AS column_name,
       ic.key_ordinal           AS key_ordinal,
       ic.is_descending_key     AS is_descending,
       ic.is_included_column    AS is_included
     FROM sys.indexes i
     JOIN sys.objects o ON o.object_id = i.object_id
     JOIN sys.schemas s ON s.schema_id = o.schema_id
     LEFT JOIN sys.index_columns ic
       ON ic.object_id = i.object_id AND ic.index_id = i.index_id
     WHERE s.name = @p0
       AND o.type = 'U'
       AND i.is_primary_key = 0
       AND i.is_unique_constraint = 0
       AND i.name IS NOT NULL
     ORDER BY OBJECT_NAME(i.object_id), i.name, ic.key_ordinal, ic.index_column_id`,
    [schema],
  )) as {
    table_name: string
    index_name: string
    is_unique: boolean
    type_desc: string
    has_filter: boolean
    filter_definition: string | null
    column_name: string | null
    key_ordinal: number | null
    is_descending?: boolean | 0 | 1 | null
    is_included?: boolean | 0 | 1 | null
  }[]
  const indexGroups = new Map<string, Map<string, MutableIndex>>()
  for (const r of indexRows) {
    if (!r.column_name) continue
    if (!indexGroups.has(r.table_name)) indexGroups.set(r.table_name, new Map())
    const byName = indexGroups.get(r.table_name)!
    let g = byName.get(r.index_name)
    if (!g) {
      g = { name: r.index_name, columns: [], unique: r.is_unique }
      if (r.type_desc && r.type_desc.toUpperCase() !== "NONCLUSTERED") {
        g.using = r.type_desc.toLowerCase()
        g.undeclarable = `it is a ${r.type_desc} index`
      }
      if (r.has_filter && r.filter_definition) {
        g.where = stripOuterParens(r.filter_definition)
        g.undeclarable = "it has a filter"
      }
      byName.set(r.index_name, g)
    }
    if (r.is_included) (g.include ??= []).push(r.column_name)
    else if (r.is_descending) g.columns.push({ column: r.column_name, direction: "desc" })
    else g.columns.push(r.column_name)
  }
  const indexesByTable = new Map<string, IntrospectedIndex[]>()
  for (const [table, groups] of indexGroups) {
    const list: IntrospectedIndex[] = [...groups.values()]
    if (list.length > 0) indexesByTable.set(table, list)
  }

  const byTable = new Map<string, IntrospectedColumn[]>()
  for (const row of columns) {
    const pkKey = `${row.TABLE_NAME}.${row.COLUMN_NAME}`
    const alone = (columns: readonly string[]): boolean =>
      columns.length === 1 && columns[0] === row.COLUMN_NAME
    const fk = [...(fkGroups.get(row.TABLE_NAME)?.values() ?? [])].find((f) => alone(f.columns))
    const identity = identityOf(row.DATA_TYPE, row.is_identity, row.seed_value, row.increment_value)
    const col: IntrospectedColumn = {
      name: row.COLUMN_NAME,
      ...mssqlColumnType({ ...row, is_identity: identity === undefined ? row.is_identity : 0 }),
      ...(identity === undefined ? {} : { identity }),
      // SQL Server takes NOT NULL on a computed column only when it is PERSISTED.
      nullable: row.IS_NULLABLE === "YES" || (Boolean(row.computed) && !row.is_persisted),
      isPrimaryKey: pkSet.has(pkKey) && (pkByTable.get(row.TABLE_NAME)?.columns.length ?? 0) === 1,
      isUnique: [...(uqGroups.get(row.TABLE_NAME)?.values() ?? [])].some(alone),
      defaultExpression: row.COLUMN_DEFAULT ?? undefined,
      ...(row.COLUMN_DEFAULT === null || row.COLUMN_DEFAULT === undefined
        ? {}
        : { defaultSql: row.COLUMN_DEFAULT }),
      ...(row.computed
        ? {
            generated: {
              expression: stripOuterParens(row.computed),
              stored: Boolean(row.is_persisted),
            },
          }
        : {}),
      references: fk
        ? {
            table: fk.references.table,
            column: fk.references.columns[0]!,
            onDelete: fk.onDelete,
            onUpdate: fk.onUpdate,
          }
        : undefined,
    }
    if (!byTable.has(row.TABLE_NAME)) byTable.set(row.TABLE_NAME, [])
    byTable.get(row.TABLE_NAME)!.push(col)
  }

  const out: IntrospectedTable[] = tables.map((t) => {
    const name = t.TABLE_NAME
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
      schema: schema === "dbo" ? undefined : schema,
      columns: byTable.get(name) ?? [],
    }
    if (constraints) Object.assign(entry, { constraints })
    if (indexes && indexes.length > 0) {
      ;(entry as { indexes?: readonly IntrospectedIndex[] }).indexes = indexes
    }
    return entry
  })
  return { dialect: "mssql", tables: out }
}

type MutableIndex = { -readonly [K in keyof IntrospectedIndex]: IntrospectedIndex[K] } & {
  columns: (string | IntrospectedIndexColumn)[]
  include?: string[]
}

/**
 * MSSQL's CHECK / filter definitions come back wrapped in parens
 * (often doubled): `((price > 0))`. Strip one balanced outer layer so
 * the expression matches what a schema author would have typed.
 */
function stripOuterParens(expr: string): string {
  let e = expr.trim()
  for (let i = 0; i < 2; i++) {
    if (!e.startsWith("(") || !e.endsWith(")")) return e
    let depth = 0
    let balanced = true
    for (let j = 0; j < e.length; j++) {
      const c = e[j]!
      if (c === "(") depth++
      else if (c === ")") {
        depth--
        if (depth === 0 && j !== e.length - 1) {
          balanced = false
          break
        }
      }
    }
    if (!balanced) return e
    e = e.slice(1, -1).trim()
  }
  return e
}

/** An IDENTITY(1,1) on int or bigint is a `serial()`; any other seed, increment or width is an identity column. */
function identityOf(
  dataType: string,
  isIdentity: 0 | 1,
  seed: string | null,
  increment: string | null,
): IntrospectedColumn["identity"] {
  if (!isIdentity) return undefined
  const t = dataType.toLowerCase()
  const plain = (seed ?? "1") === "1" && (increment ?? "1") === "1"
  if (plain && (t === "int" || t === "integer" || t === "bigint")) return undefined
  return {
    kind: "always",
    ...(seed === null || seed === "1" ? {} : { startWith: seed }),
    ...(increment === null || increment === "1" ? {} : { incrementBy: increment }),
  }
}

const MSSQL_FACTORIES: Readonly<Record<string, string>> = {
  smallint: "smallint",
  int: "integer",
  bigint: "bigint",
  real: "real",
  float: "doublePrecision",
  bit: "boolean",
  "nvarchar(max)": "text",
  "varbinary(max)": "bytea",
  "datetimeoffset(7)": "timestamptz",
  date: "date",
  "time(7)": "time",
  uniqueidentifier: "uuid",
  money: "money",
}

interface MssqlColumnType {
  DATA_TYPE: string
  is_identity: 0 | 1
  CHARACTER_MAXIMUM_LENGTH?: number | null
  DATETIME_PRECISION?: number | null
  type_precision?: number | null
  type_scale?: number | null
}

function fullType(row: MssqlColumnType): string {
  const t = row.DATA_TYPE.toLowerCase()
  const length = row.CHARACTER_MAXIMUM_LENGTH
  switch (t) {
    case "varchar":
    case "char":
    case "nvarchar":
    case "nchar":
    case "varbinary":
    case "binary":
      return typeof length === "number" ? `${t}(${length === -1 ? "max" : length})` : t
    case "decimal":
    case "numeric":
      return typeof row.type_precision === "number"
        ? `${t}(${row.type_precision},${row.type_scale ?? 0})`
        : t
    case "datetime2":
    case "datetimeoffset":
    case "time":
      return `${t}(${row.DATETIME_PRECISION ?? 7})`
  }
  return t
}

/** The factory that prints exactly the type of the column, or the type itself. */
function mssqlColumnType(row: MssqlColumnType): ReadType {
  const type = fullType(row)
  if (row.is_identity && type === "int") return { dataType: "serial" }
  if (row.is_identity && type === "bigint") return { dataType: "bigserial" }
  if (Object.hasOwn(MSSQL_FACTORIES, type)) return { dataType: MSSQL_FACTORIES[type]! }
  const sized = /^(nvarchar|nchar|numeric|datetime2)\((\d+(?:,\d+)?)\)$/.exec(type)
  if (sized !== null) {
    return {
      dataType: sized[1] === "nchar" ? "char" : sized[1]!,
      typeArgs: sized[2]!.split(",").map(Number),
    }
  }
  return ownType(row.DATA_TYPE.toLowerCase(), type)
}
