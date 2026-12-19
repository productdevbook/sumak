import type { Driver } from "../driver/types.ts"
import { InvalidArgumentError } from "../errors.ts"
import { introspectPgObjects } from "./pg-objects.ts"
import { readGrantRows, readRoleRows, TABLE_PRIVILEGES } from "./pg-roles.ts"
import type {
  IntrospectedColumn,
  IntrospectedConstraints,
  IntrospectedGrant,
  IntrospectedIndex,
  IntrospectedIndexColumn,
  IntrospectedSchema,
  IntrospectedSequence,
  IntrospectedTable,
} from "./types.ts"

/**
 * Read the PostgreSQL schema reachable through `driver`, normalised
 * into sumak's {@link IntrospectedSchema} shape.
 *
 * Reads:
 * - `information_schema.tables`: list user tables in the target schema.
 * - `information_schema.columns`: name, type, nullable, default.
 * - `information_schema.table_constraints` + `key_column_usage`:
 *   primary keys and unique constraints.
 * - `information_schema.referential_constraints` +
 *   `key_column_usage`: foreign keys with ON DELETE / ON UPDATE.
 * - `pg_type` / `pg_enum`, `pg_class`, `pg_proc`, `pg_trigger`, `pg_policies`: enums,
 *   views, functions, triggers, row level security and policies, skipping
 *   objects that belong to an extension.
 *
 * `schema` defaults to `public`. To introspect a different schema,
 * pass `{ schema: "app" }`. System schemas (`pg_catalog`,
 * `information_schema`) are filtered out regardless.
 */
export async function introspectPg(
  driver: Driver,
  options: { schema?: string | readonly string[]; roles?: readonly string[] } = {},
): Promise<IntrospectedSchema> {
  const base = await introspectNamespaces(driver, options.schema)
  const names = options.roles ?? []
  if (names.length === 0) return base
  const requested = options.schema
  const namespaces = typeof requested === "object" ? requested : [requested ?? "public"]
  return withRoles(driver, base, namespaces, names)
}

async function withRoles(
  driver: Driver,
  base: IntrospectedSchema,
  namespaces: readonly string[],
  names: readonly string[],
): Promise<IntrospectedSchema> {
  const roles = await readRoleRows(driver, names)
  const found = new Set(roles.map((r) => r.name))
  const missing = names.filter((n) => !found.has(n))
  if (missing.length > 0) {
    throw new InvalidArgumentError(
      `introspect: role ${missing.map((n) => `"${n}"`).join(", ")} does not exist`,
    )
  }
  const rows = await readGrantRows(driver, namespaces, names)
  const grants = new Map<
    string,
    {
      entry: Omit<IntrospectedGrant, "privileges">
      list: IntrospectedGrant["privileges"][number][]
    }
  >()
  for (const r of rows) {
    const id = `${r.role}\0${r.namespace}\0${r.table}`
    let g = grants.get(id)
    if (g === undefined) {
      g = {
        entry: {
          table: r.table,
          ...(r.namespace === namespaces[0] ? {} : { schema: r.namespace }),
          role: r.role,
        },
        list: [],
      }
      grants.set(id, g)
    }
    g.list.push(r.privilege)
  }
  for (const g of grants.values()) {
    g.list.sort((a, b) => TABLE_PRIVILEGES.indexOf(a) - TABLE_PRIVILEGES.indexOf(b))
  }
  return {
    ...base,
    roles,
    grants: [...grants.values()].map((g) => ({ ...g.entry, privileges: g.list })),
  }
}

async function introspectNamespaces(
  driver: Driver,
  requested: string | readonly string[] | undefined,
): Promise<IntrospectedSchema> {
  if (requested === undefined || typeof requested === "string") {
    return introspectNamespace(driver, requested ?? "public", undefined)
  }
  const [first, ...rest] = requested
  if (first === undefined) throw new InvalidArgumentError("introspect: schema lists no namespace")
  const main = await introspectNamespace(driver, first, first)
  const others: IntrospectedSchema[] = []
  for (const ns of rest) others.push(await introspectNamespace(driver, ns, first))
  const all = [main, ...others]
  const rls = Object.assign({}, ...all.map((s) => s.rls ?? {})) as Record<
    string,
    "enable" | "force"
  >
  const warnings = all.flatMap((s) => s.warnings ?? [])
  const sequences = await readSequences(driver, requested)
  return {
    dialect: "pg",
    tables: all.flatMap((s) => s.tables),
    enums: all.flatMap((s) => s.enums ?? []),
    views: all.flatMap((s) => s.views ?? []),
    functions: all.flatMap((s) => s.functions ?? []),
    triggers: all.flatMap((s) => s.triggers ?? []),
    rls,
    policies: all.flatMap((s) => s.policies ?? []),
    ...(warnings.length > 0 ? { warnings } : {}),
    schemas: rest,
    ...(sequences.length === 0 ? {} : { sequences }),
  }
}

async function readSequences(
  driver: Driver,
  namespaces: readonly string[],
): Promise<IntrospectedSequence[]> {
  const rows = (await driver.query(
    `SELECT n.nspname AS ns, c.relname AS name, format_type(sq.seqtypid, NULL) AS type,
            sq.seqstart::text AS start, sq.seqincrement::text AS inc, sq.seqmin::text AS min,
            sq.seqmax::text AS max, sq.seqcache::text AS cache, sq.seqcycle AS cycle
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_sequence sq ON sq.seqrelid = c.oid
      WHERE c.relkind = 'S' AND n.nspname IN (${namespaces.map((_, i) => `$${i + 1}`).join(", ")})
        AND NOT EXISTS (SELECT 1 FROM pg_depend d
                         WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
                           AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i', 'e'))
      ORDER BY n.nspname, c.relname`,
    [...namespaces],
  )) as unknown as {
    ns: string
    name: string
    type: IntrospectedSequence["dataType"]
    start: string
    inc: string
    min: string
    max: string
    cache: string
    cycle: boolean
  }[]
  return rows.map((r) => ({
    name: r.name,
    ...(r.ns === namespaces[0] ? {} : { schema: r.ns }),
    dataType: r.type,
    start: r.start,
    increment: r.inc,
    minValue: r.min,
    maxValue: r.max,
    cache: r.cache,
    cycle: r.cycle,
  }))
}

async function introspectNamespace(
  driver: Driver,
  schema: string,
  defaultNamespace: string | undefined,
): Promise<IntrospectedSchema> {
  const target = (ns: string, table: string): string =>
    defaultNamespace === undefined || ns === defaultNamespace ? table : `${ns}.${table}`

  const tables = (await driver.query(
    `SELECT table_name FROM information_schema.tables
       WHERE table_schema = $1 AND table_type = 'BASE TABLE'
       ORDER BY table_name`,
    [schema],
  )) as { table_name: string }[]

  const columns = (await driver.query(
    `SELECT
       c.table_name,
       c.column_name,
       c.is_nullable,
       c.data_type,
       c.udt_name,
       c.udt_schema,
       c.column_default,
       c.character_maximum_length,
       c.numeric_precision,
       c.numeric_scale,
       pa.attndims,
       pa.formatted,
       c.identity_generation,
       c.identity_start,
       c.identity_increment
     FROM information_schema.columns c
     LEFT JOIN (
       SELECT cl.relname, a.attname, a.attndims, format_type(a.atttypid, a.atttypmod) AS formatted
         FROM pg_attribute a
         JOIN pg_class cl ON cl.oid = a.attrelid
         JOIN pg_namespace ns ON ns.oid = cl.relnamespace
        WHERE ns.nspname = $1 AND a.attnum > 0 AND NOT a.attisdropped
     ) pa ON pa.relname = c.table_name AND pa.attname = c.column_name
     WHERE c.table_schema = $1
     ORDER BY c.table_name, c.ordinal_position`,
    [schema],
  )) as {
    table_name: string
    column_name: string
    is_nullable: "YES" | "NO"
    data_type: string
    udt_name: string
    udt_schema: string
    column_default: string | null
    character_maximum_length: number | null
    numeric_precision: number | null
    numeric_scale: number | null
    attndims: number | null
    formatted: string | null
    identity_generation: "ALWAYS" | "BY DEFAULT" | null
    identity_start: string | null
    identity_increment: string | null
  }[]

  const pkRows = (await driver.query(
    `SELECT tc.table_name, tc.constraint_name, kcu.column_name, kcu.ordinal_position
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name
        AND tc.table_schema = kcu.table_schema
       WHERE tc.table_schema = $1 AND tc.constraint_type = 'PRIMARY KEY'
       ORDER BY tc.table_name, kcu.ordinal_position`,
    [schema],
  )) as {
    table_name: string
    constraint_name: string
    column_name: string
    ordinal_position: number
  }[]
  const pkSet = new Set(pkRows.map((r) => `${r.table_name}.${r.column_name}`))
  const pkByTable = new Map<string, { name: string; columns: string[] }>()
  for (const r of pkRows) {
    let g = pkByTable.get(r.table_name)
    if (!g) {
      g = { name: r.constraint_name, columns: [] }
      pkByTable.set(r.table_name, g)
    }
    g.columns.push(r.column_name)
  }

  const uqRows = (await driver.query(
    `SELECT tc.table_name, tc.constraint_name, kcu.column_name, kcu.ordinal_position
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name
        AND tc.table_schema = kcu.table_schema
       WHERE tc.table_schema = $1 AND tc.constraint_type = 'UNIQUE'
       ORDER BY tc.table_name, tc.constraint_name, kcu.ordinal_position`,
    [schema],
  )) as {
    table_name: string
    constraint_name: string
    column_name: string
    ordinal_position: number
  }[]
  // For column-level `isUnique` we only flag columns that sit alone in
  // a UNIQUE constraint. Composite uniques round-trip as table-level
  // `IntrospectedConstraints.uniques`.
  const uqGroups = new Map<string, Map<string, string[]>>()
  for (const r of uqRows) {
    if (!uqGroups.has(r.table_name)) uqGroups.set(r.table_name, new Map())
    const byName = uqGroups.get(r.table_name)!
    if (!byName.has(r.constraint_name)) byName.set(r.constraint_name, [])
    byName.get(r.constraint_name)!.push(r.column_name)
  }
  const uqSet = new Set<string>()
  const uqCompositeByTable = new Map<string, Array<{ name: string; columns: string[] }>>()
  for (const [table, groups] of uqGroups) {
    for (const [name, cols] of groups) {
      if (cols.length === 1) {
        uqSet.add(`${table}.${cols[0]!}`)
      } else {
        if (!uqCompositeByTable.has(table)) uqCompositeByTable.set(table, [])
        uqCompositeByTable.get(table)!.push({ name, columns: cols })
      }
    }
  }

  // CHECK constraints — names + body. `pg_get_constraintdef` emits the
  // full `CHECK (<expr>)` form; we strip the outer wrapper so the body
  // matches what schema authors would write in a `CheckDef.expression`.
  const checkRows = (await driver.query(
    `SELECT c.conname AS name, pg_get_constraintdef(c.oid) AS def, r.relname AS table_name
       FROM pg_catalog.pg_constraint c
       JOIN pg_catalog.pg_class r ON r.oid = c.conrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
       WHERE n.nspname = $1 AND c.contype = 'c'
       ORDER BY r.relname, c.conname`,
    [schema],
  )) as { name: string; def: string; table_name: string }[]
  const checksByTable = new Map<string, Array<{ name: string; expression: string }>>()
  for (const r of checkRows) {
    const expr = stripCheckWrapper(r.def)
    if (!checksByTable.has(r.table_name)) checksByTable.set(r.table_name, [])
    checksByTable.get(r.table_name)!.push({ name: r.name, expression: expr })
  }

  // Indexes — only non-PK and non-UNIQUE-constraint indexes. PK and
  // UNIQUE indexes are already round-tripped via constraints; emitting
  // them again here would cause drift when re-applying the schema.
  const indexRows = (await driver.query(
    `SELECT
       i.relname   AS index_name,
       t.relname   AS table_name,
       ix.indisunique AS is_unique,
       pg_get_expr(ix.indpred, ix.indrelid) AS predicate,
       am.amname   AS using_method,
       pg_get_indexdef(ix.indexrelid, 0, true) AS definition,
       i.reloptions AS options,
       ix.indnkeyatts AS key_count,
       (
         SELECT json_agg(json_build_object(
           'name', a.attname,
           'text', pg_get_indexdef(ix.indexrelid, k.ord::int, true),
           'desc', k.ord <= ix.indnkeyatts AND (ix.indoption[k.ord - 1] & 1) <> 0,
           'nullsFirst', k.ord <= ix.indnkeyatts AND (ix.indoption[k.ord - 1] & 2) <> 0,
           'opclass', CASE
             WHEN oc.oid IS NULL OR oc.opcdefault THEN NULL
             WHEN pg_opclass_is_visible(oc.oid) THEN oc.opcname
             ELSE ocn.nspname || '.' || oc.opcname END,
           'collate', CASE
             WHEN co.oid IS NULL OR co.oid = a.attcollation THEN NULL
             WHEN pg_collation_is_visible(co.oid) THEN co.collname
             ELSE con.nspname || '.' || co.collname END,
           'hasOptions', ia.attoptions IS NOT NULL
         ) ORDER BY k.ord)
         FROM unnest(ix.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
         LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
         LEFT JOIN pg_attribute ia ON ia.attrelid = i.oid AND ia.attnum = k.ord
         LEFT JOIN pg_opclass oc ON k.ord <= ix.indnkeyatts AND oc.oid = ix.indclass[k.ord - 1]
         LEFT JOIN pg_namespace ocn ON ocn.oid = oc.opcnamespace
         LEFT JOIN pg_collation co ON k.ord <= ix.indnkeyatts
           AND co.oid = NULLIF(ix.indcollation[k.ord - 1], 0)
         LEFT JOIN pg_namespace con ON con.oid = co.collnamespace
       ) AS keys
     FROM pg_index ix
     JOIN pg_class i ON i.oid = ix.indexrelid
     JOIN pg_class t ON t.oid = ix.indrelid
     JOIN pg_namespace n ON n.oid = t.relnamespace
     JOIN pg_am am ON am.oid = i.relam
     LEFT JOIN pg_constraint con ON con.conindid = i.oid
     WHERE n.nspname = $1 AND con.oid IS NULL
     ORDER BY t.relname, i.relname`,
    [schema],
  )) as {
    index_name: string
    table_name: string
    is_unique: boolean
    predicate: string | null
    using_method: string
    definition: string
    options: string[] | null
    key_count: number
    keys: IndexKeyRow[] | string
  }[]
  const warnings: string[] = []
  const indexesByTable = new Map<string, IntrospectedIndex[]>()
  for (const r of indexRows) {
    const idx = readIndex(r, warnings)
    if (!indexesByTable.has(r.table_name)) indexesByTable.set(r.table_name, [])
    indexesByTable.get(r.table_name)!.push(idx)
  }

  const fkRows = (await driver.query(
    `SELECT
       rc.constraint_name AS constraint_name,
       kcu.table_name     AS from_table,
       kcu.column_name    AS from_column,
       kcu.ordinal_position,
       ccu.table_name     AS to_table,
       ccu.table_schema   AS to_schema,
       ccu.column_name    AS to_column,
       rc.delete_rule     AS on_delete,
       rc.update_rule     AS on_update
     FROM information_schema.referential_constraints rc
     JOIN information_schema.key_column_usage kcu
       ON kcu.constraint_name = rc.constraint_name
      AND kcu.table_schema   = rc.constraint_schema
     JOIN information_schema.constraint_column_usage ccu
       ON ccu.constraint_name = rc.unique_constraint_name
      AND ccu.table_schema    = rc.unique_constraint_schema
     WHERE kcu.table_schema = $1
     ORDER BY kcu.table_name, rc.constraint_name, kcu.ordinal_position`,
    [schema],
  )) as {
    constraint_name: string
    from_table: string
    from_column: string
    ordinal_position: number
    to_table: string
    to_schema: string
    to_column: string
    on_delete: string
    on_update: string
  }[]
  for (const r of fkRows) r.to_table = target(r.to_schema, r.to_table)
  // Column-level `references` lookup (used by the legacy single-column
  // short form). For composite FKs we populate the table-level
  // `foreignKeys` entry instead.
  const fkMap = new Map<string, (typeof fkRows)[number]>()
  for (const r of fkRows) fkMap.set(`${r.from_table}.${r.from_column}`, r)
  const fkGroups = new Map<
    string,
    Map<
      string,
      {
        name: string
        columns: string[]
        to_table: string
        to_columns: string[]
        on_delete: string
        on_update: string
      }
    >
  >()
  for (const r of fkRows) {
    if (!fkGroups.has(r.from_table)) fkGroups.set(r.from_table, new Map())
    const byName = fkGroups.get(r.from_table)!
    let g = byName.get(r.constraint_name)
    if (!g) {
      g = {
        name: r.constraint_name,
        columns: [],
        to_table: r.to_table,
        to_columns: [],
        on_delete: r.on_delete,
        on_update: r.on_update,
      }
      byName.set(r.constraint_name, g)
    }
    g.columns.push(r.from_column)
    g.to_columns.push(r.to_column)
  }

  const objects = await introspectPgObjects(driver, schema, defaultNamespace)
  const enumNames = new Set(objects.enums.map((e) => e.name))

  const byTable = new Map<string, IntrospectedColumn[]>()
  for (const row of columns) {
    const isArray = row.data_type === "ARRAY"
    const elementUdt = isArray ? row.udt_name.replace(/^_/, "") : row.udt_name
    const enumName = target(schema, elementUdt)
    const isEnum = row.udt_schema === schema && enumNames.has(enumName)
    const mapped = isEnum
      ? { dataType: elementUdt }
      : mapPgType(
          elementUdt,
          isArray ? null : row.column_default,
          row.formatted?.replace(/(?:\[\])+$/, "") ?? null,
        )
    const key = row.table_name
    const pkKey = `${row.table_name}.${row.column_name}`
    const fk = fkMap.get(pkKey)
    const col: IntrospectedColumn = {
      name: row.column_name,
      dataType: mapped.dataType,
      ...(isEnum ? { enumName } : {}),
      ...(mapped.typeArgs === undefined ? {} : { typeArgs: mapped.typeArgs }),
      ...(mapped.customType === undefined ? {} : { customType: mapped.customType }),
      ...(isArray ? { arrayDims: Math.max(1, row.attndims ?? 1) } : {}),
      nullable: row.is_nullable === "YES",
      isPrimaryKey: pkSet.has(pkKey),
      isUnique: uqSet.has(pkKey),
      defaultExpression: row.column_default ?? undefined,
      ...(row.identity_generation === null
        ? {}
        : {
            identity: {
              kind:
                row.identity_generation === "ALWAYS" ? ("always" as const) : ("byDefault" as const),
              ...(row.identity_start === null || row.identity_start === "1"
                ? {}
                : { startWith: row.identity_start }),
              ...(row.identity_increment === null || row.identity_increment === "1"
                ? {}
                : { incrementBy: row.identity_increment }),
            },
          }),
      references: fk
        ? {
            table: fk.to_table,
            column: fk.to_column,
            onDelete: fk.on_delete,
            onUpdate: fk.on_update,
          }
        : undefined,
    }
    if (!byTable.has(key)) byTable.set(key, [])
    byTable.get(key)!.push(col)
  }

  const out: IntrospectedTable[] = tables.map((t) => {
    const name = t.table_name
    const constraints = buildConstraints(
      name,
      pkByTable,
      uqCompositeByTable,
      checksByTable,
      fkGroups,
    )
    const indexes = indexesByTable.get(name)
    const entry: IntrospectedTable = {
      name,
      schema:
        schema === "public" && (defaultNamespace === undefined || defaultNamespace === schema)
          ? undefined
          : schema,
      columns: byTable.get(name) ?? [],
    }
    if (constraints) (entry as { constraints?: IntrospectedConstraints }).constraints = constraints
    if (indexes && indexes.length > 0) {
      ;(entry as { indexes?: readonly IntrospectedIndex[] }).indexes = indexes
    }
    return entry
  })

  return {
    dialect: "pg",
    tables: out,
    ...objects,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

/**
 * Compose the per-table `IntrospectedConstraints` value from the
 * several catalog lookups. We always set a `primaryKey` when present —
 * even a single-column PK — so the shape is consistent across tables;
 * single-column `isPrimaryKey` flags on columns are kept for legacy
 * callers but the canonical location is the table-level field.
 */
function buildConstraints(
  table: string,
  pk: Map<string, { name: string; columns: string[] }>,
  uqComposite: Map<string, Array<{ name: string; columns: string[] }>>,
  checks: Map<string, Array<{ name: string; expression: string }>>,
  fks: Map<
    string,
    Map<
      string,
      {
        name: string
        columns: string[]
        to_table: string
        to_columns: string[]
        on_delete: string
        on_update: string
      }
    >
  >,
): IntrospectedConstraints | undefined {
  const pkEntry = pk.get(table)
  const uqs = uqComposite.get(table)
  const cks = checks.get(table)
  const fkByName = fks.get(table)

  type FkEntry = {
    name?: string
    columns: readonly string[]
    references: { table: string; columns: readonly string[] }
    onDelete?: string
    onUpdate?: string
  }
  const compositeFks: FkEntry[] = []
  if (fkByName) {
    for (const fk of fkByName.values()) {
      if (fk.columns.length === 1) continue
      compositeFks.push({
        name: fk.name,
        columns: [...fk.columns],
        references: { table: fk.to_table, columns: [...fk.to_columns] },
        onDelete: fk.on_delete,
        onUpdate: fk.on_update,
      })
    }
  }

  const hasAnything =
    pkEntry !== undefined ||
    (uqs && uqs.length > 0) ||
    (cks && cks.length > 0) ||
    compositeFks.length > 0
  if (!hasAnything) return undefined

  const out: Writable<IntrospectedConstraints> = {}
  if (pkEntry) {
    out.primaryKey =
      pkEntry.columns.length === 1
        ? { columns: [...pkEntry.columns] } // single-col PK: skip the auto-generated name
        : { name: pkEntry.name, columns: [...pkEntry.columns] }
  }
  if (uqs && uqs.length > 0)
    out.uniques = uqs.map((u) => ({ name: u.name, columns: [...u.columns] }))
  if (cks && cks.length > 0)
    out.checks = cks.map((c) => ({ name: c.name, expression: c.expression }))
  if (compositeFks.length > 0) out.foreignKeys = compositeFks
  return out
}

type Writable<T> = { -readonly [K in keyof T]: T[K] }

/**
 * `pg_get_constraintdef` returns something like `CHECK ((price > 0))`.
 * Strip the outer `CHECK ((...))` wrapper so the body matches what a
 * sumak schema author would have typed.
 */
function stripCheckWrapper(def: string): string {
  const m = /^CHECK\s*\((.*)\)\s*$/is.exec(def.trim())
  if (!m) return def.trim()
  // The inner group often has its own wrapping parens from PG. Drop one
  // layer if it's there — but leave the body untouched beyond that.
  const inner = m[1]!.trim()
  if (inner.startsWith("(") && inner.endsWith(")")) {
    // Only drop if the outer parens are balanced on their own (don't
    // strip when the body is `(a) AND (b)`). Cheap check: depth stays
    // > 0 until the final char.
    let depth = 0
    let matched = true
    for (let i = 0; i < inner.length; i++) {
      const c = inner[i]!
      if (c === "(") depth++
      else if (c === ")") {
        depth--
        if (depth === 0 && i !== inner.length - 1) {
          matched = false
          break
        }
      }
    }
    if (matched) return inner.slice(1, -1).trim()
  }
  return inner
}

/**
 * PG data-type vocabulary → sumak column-factory name. A `serial` row
 * shows up as `integer` in information_schema plus a `nextval(...)`
 * default — we detect that here and emit `serial`.
 */
function mapPgType(
  udt: string,
  defaultExpr: string | null,
  formatted: string | null,
): { dataType: string; typeArgs?: readonly number[]; customType?: string } {
  const t = udt.toLowerCase()
  if (t === "vector") {
    const size = /^vector\((\d+)\)$/.exec(formatted ?? "")
    return size === null
      ? { dataType: "vector", customType: udt }
      : { dataType: "vector", typeArgs: [Number(size[1])] }
  }
  const dataType = factoryOf(t, defaultExpr)
  return dataType === undefined ? { dataType: udt, customType: udt } : { dataType }
}

const PG_TYPE_FACTORIES = new Set([
  "inet",
  "cidr",
  "macaddr",
  "tsvector",
  "citext",
  "int4range",
  "int8range",
  "numrange",
  "tsrange",
  "tstzrange",
  "daterange",
  "geometry",
])

function factoryOf(t: string, defaultExpr: string | null): string | undefined {
  if ((t === "int4" || t === "integer") && defaultExpr?.startsWith("nextval(")) return "serial"
  if (t === "int8" && defaultExpr?.startsWith("nextval(")) return "bigserial"
  if (PG_TYPE_FACTORIES.has(t)) return t
  switch (t) {
    case "int2":
      return "smallint"
    case "int4":
      return "integer"
    case "int8":
      return "bigint"
    case "float4":
      return "real"
    case "float8":
      return "doublePrecision"
    case "bool":
      return "boolean"
    case "varchar":
      return "varchar"
    case "bpchar":
      return "char"
    case "text":
      return "text"
    case "timestamp":
      return "timestamp"
    case "timestamptz":
      return "timestamptz"
    case "date":
      return "date"
    case "time":
      return "time"
    case "interval":
      return "interval"
    case "uuid":
      return "uuid"
    case "json":
      return "json"
    case "jsonb":
      return "jsonb"
    case "bytea":
      return "bytea"
    case "numeric":
      return "numeric"
    default:
      return undefined
  }
}

interface IndexKeyRow {
  name: string | null
  text: string
  desc: boolean
  nullsFirst: boolean
  opclass: string | null
  collate: string | null
  hasOptions: boolean
}

function readIndex(
  r: {
    index_name: string
    table_name: string
    is_unique: boolean
    predicate: string | null
    using_method: string
    definition: string
    options: string[] | null
    key_count: number
    keys: IndexKeyRow[] | string
  },
  warnings: string[],
): IntrospectedIndex {
  const keys: IndexKeyRow[] = typeof r.keys === "string" ? JSON.parse(r.keys) : (r.keys ?? [])
  const keyRows = keys.slice(0, r.key_count)
  const include = keys.slice(r.key_count).flatMap((k) => (k.name === null ? [] : [k.name]))
  const idx: {
    -readonly [K in keyof IntrospectedIndex]: IntrospectedIndex[K]
  } = { name: r.index_name, columns: [], unique: r.is_unique }

  if (keyRows.some((k) => k.hasOptions)) {
    warnings.push(
      `index "${r.index_name}" on "${r.table_name}" has operator class parameters; its columns are kept as one expression`,
    )
    idx.columns = [{ expression: keyListOf(r.definition) }]
  } else {
    idx.columns = keyRows.map((k): string | IntrospectedIndexColumn => {
      const out: { -readonly [K in keyof IntrospectedIndexColumn]: IntrospectedIndexColumn[K] } = {}
      if (k.name === null) out.expression = k.text
      else out.column = k.name
      if (k.desc) out.direction = "desc"
      if (k.desc && !k.nullsFirst) out.nulls = "last"
      if (!k.desc && k.nullsFirst) out.nulls = "first"
      if (k.opclass !== null) out.opclass = k.opclass
      if (k.collate !== null && k.name !== null) out.collate = k.collate
      return out.column !== undefined && Object.keys(out).length === 1 ? out.column : out
    })
  }
  if (include.length > 0) idx.include = include
  if (r.using_method && r.using_method !== "btree") idx.using = r.using_method
  if (r.options && r.options.length > 0) {
    const params: Record<string, string | number | boolean> = {}
    for (const option of r.options) {
      const at = option.indexOf("=")
      const key = at === -1 ? option : option.slice(0, at)
      const value = at === -1 ? "true" : option.slice(at + 1)
      params[key] =
        value === "true"
          ? true
          : value === "false"
            ? false
            : /^-?\d+(\.\d+)?$/.test(value)
              ? Number(value)
              : value
    }
    idx.with = params
  }
  if (r.predicate) idx.where = r.predicate
  return idx
}

function keyListOf(definition: string): string {
  const open = definition.indexOf(" (", definition.indexOf(" USING "))
  let depth = 0
  let quote: string | undefined
  for (let i = open + 1; i < definition.length; i++) {
    const ch = definition[i]!
    if (quote !== undefined) {
      if (ch === quote) quote = undefined
      continue
    }
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === "(") depth++
    else if (ch === ")" && --depth === 0) return definition.slice(open + 2, i)
  }
  return definition
}
