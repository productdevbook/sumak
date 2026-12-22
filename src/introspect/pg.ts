import type { Driver } from "../driver/types.ts"
import { InvalidArgumentError } from "../errors.ts"
import { HISTORY_TABLE } from "../migrate/history-table.ts"
import { isSpatialShape } from "../schema/spatial.ts"
import { quote } from "../utils/quote.ts"
import { isDefaultName, ownType } from "./own-type.ts"
import type { ReadType } from "./own-type.ts"
import { introspectPgObjects, notExtensionOwned } from "./pg-objects.ts"
import { parsePartitionBound, partitionByOf, readPartitions } from "./pg-partitions.ts"
import { readGrantRows, readRoleRows, TABLE_PRIVILEGES } from "./pg-roles.ts"
import { sequenceRows } from "./pg-sequences.ts"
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
 * - `information_schema.columns`, `pg_attribute`: name, type, nullable, default, generation
 *   expression, comment.
 * - `pg_constraint`: primary keys, unique constraints and foreign keys with their actions, checks.
 * - `pg_partitioned_table`, `pg_inherits`: the partition key and the partitions right below a table.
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
      `introspect: role ${missing.map(quote).join(", ")} does not exist`,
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
  const rows = await sequenceRows(
    driver,
    namespaces,
    `NOT EXISTS (SELECT 1 FROM pg_depend d
                         WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
                           AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i', 'e'))`,
  )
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
    `SELECT c.relname AS table_name, c.relkind = 'p' AS partitioned
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND NOT c.relispartition
        AND c.relname <> '${HISTORY_TABLE}'
        AND ${notExtensionOwned("pg_class", "c.oid")}
      ORDER BY c.relname`,
    [schema],
  )) as { table_name: string; partitioned?: boolean }[]
  const partitioned = tables.some((t) => t.partitioned === true)
    ? await readPartitions(driver, schema)
    : { keys: [], partitions: [] }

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
       pa.stored_kind,
       pa.comment,
       pa.collation,
       pa.owns_sequence,
       c.generation_expression,
       c.identity_generation,
       c.identity_start,
       c.identity_increment
     FROM information_schema.columns c
     LEFT JOIN (
       SELECT cl.relname, a.attname, a.attndims, format_type(a.atttypid, a.atttypmod) AS formatted,
              a.attgenerated::text AS stored_kind, col_description(cl.oid, a.attnum) AS comment,
              (SELECT co.collname FROM pg_collation co JOIN pg_type ty ON ty.oid = a.atttypid
                WHERE co.oid = a.attcollation AND co.oid <> ty.typcollation) AS collation,
              EXISTS (SELECT 1 FROM pg_depend sd JOIN pg_class sq ON sq.oid = sd.objid AND sq.relkind = 'S'
                       WHERE sd.classid = 'pg_class'::regclass AND sd.refclassid = 'pg_class'::regclass
                         AND sd.refobjid = cl.oid AND sd.refobjsubid = a.attnum AND sd.deptype = 'a') AS owns_sequence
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
    stored_kind: string | null
    comment: string | null
    collation?: string | null
    owns_sequence: boolean | null
    generation_expression: string | null
    identity_generation: "ALWAYS" | "BY DEFAULT" | null
    identity_start: string | null
    identity_increment: string | null
  }[]

  const keys = await readKeys(driver, schema, target)
  const warnings: string[] = []
  for (const x of keys.excluded) {
    warnings.push(
      `exclusion constraint "${x.name}" on "${target(schema, x.table)}" is left out: declare it in the table constraints`,
    )
  }
  for (const x of keys.deferrablePrimary) {
    warnings.push(
      `primary key "${x.name}" on "${target(schema, x.table)}" is DEFERRABLE, which a schema cannot declare`,
    )
  }

  // CHECK constraints — names + body. `pg_get_constraintdef` emits the
  // full `CHECK (<expr>)` form; we strip the outer wrapper so the body
  // matches what schema authors would write in a `CheckDef.expression`.
  const checkRows = (await driver.query(
    `SELECT c.conname AS name, pg_get_constraintdef(c.oid) AS def, r.relname AS table_name
       FROM pg_catalog.pg_constraint c
       JOIN pg_catalog.pg_class r ON r.oid = c.conrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
       WHERE n.nspname = $1 AND c.contype = 'c' AND c.conrelid <> 0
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
       ix.indnullsnotdistinct AS nulls_not_distinct,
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
     LEFT JOIN pg_constraint con ON con.conindid = i.oid AND con.contype IN ('p', 'u', 'x')
     WHERE n.nspname = $1 AND con.oid IS NULL AND t.relkind IN ('r', 'p', 'm')
       AND ${notExtensionOwned("pg_class", "t.oid")}
     ORDER BY t.relname, i.relname`,
    [schema],
  )) as {
    index_name: string
    table_name: string
    is_unique: boolean
    nulls_not_distinct: boolean
    predicate: string | null
    using_method: string
    definition: string
    options: string[] | null
    key_count: number
    keys: IndexKeyRow[] | string
  }[]
  const indexesByTable = new Map<string, IntrospectedIndex[]>()
  for (const r of indexRows) {
    const idx = readIndex(r, warnings)
    if (!indexesByTable.has(r.table_name)) indexesByTable.set(r.table_name, [])
    indexesByTable.get(r.table_name)!.push(idx)
  }

  const read = await introspectPgObjects(driver, schema, defaultNamespace, { materialized: true })
  const objects = {
    ...read,
    views: read.views.map((v) => {
      const indexes = v.materialized ? indexesByTable.get(v.name) : undefined
      return indexes === undefined ? v : { ...v, indexes }
    }),
  }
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
          !isArray &&
            row.owns_sequence === true &&
            row.column_default?.startsWith("nextval(") === true,
          row.formatted?.replace(/(?:\[\])+$/, "") ?? null,
        )
    const key = row.table_name
    const table = keys.tables.get(key)
    const unique = table?.uniques.find(
      (u) => u.columns.length === 1 && u.columns[0] === row.column_name,
    )
    const fk = table?.foreignKeys.find(
      (f) => f.columns.length === 1 && f.columns[0] === row.column_name,
    )
    const col: IntrospectedColumn = {
      name: row.column_name,
      dataType: mapped.dataType,
      ...(isEnum ? { enumName } : {}),
      ...(mapped.typeArgs === undefined ? {} : { typeArgs: mapped.typeArgs }),
      ...(mapped.customType === undefined ? {} : { customType: mapped.customType }),
      ...(isArray ? { arrayDims: Math.max(1, row.attndims ?? 1) } : {}),
      nullable: row.is_nullable === "YES",
      isPrimaryKey: table?.primaryKey?.columns.includes(row.column_name) ?? false,
      isUnique: unique !== undefined,
      ...(unique?.nullsNotDistinct ? { uniqueNullsNotDistinct: true } : {}),
      ...(unique?.deferrable === undefined ? {} : { uniqueDeferrable: unique.deferrable }),
      defaultExpression: row.column_default ?? undefined,
      ...(row.column_default === null ? {} : { defaultSql: row.column_default }),
      ...(row.generation_expression === null
        ? {}
        : {
            generated: {
              expression: row.generation_expression,
              stored: row.stored_kind !== "v",
            },
          }),
      ...(row.collation ? { collation: row.collation } : {}),
      ...(row.comment === null || row.comment === undefined ? {} : { comment: row.comment }),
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
            table: fk.references.table,
            column: fk.references.columns[0]!,
            onDelete: fk.onDelete,
            onUpdate: fk.onUpdate,
            ...(fk.deferrable === undefined ? {} : { deferrable: fk.deferrable }),
          }
        : undefined,
    }
    if (!byTable.has(key)) byTable.set(key, [])
    byTable.get(key)!.push(col)
  }

  const out: IntrospectedTable[] = tables.map((t) => {
    const name = t.table_name
    const constraints = buildConstraints(name, keys.tables.get(name), checksByTable.get(name))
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
    const key = partitioned.keys.find((k) => k.table === name)
    if (key === undefined) return entry
    if (key.computed) {
      warnings.push(
        `table "${target(schema, name)}" is partitioned by ${key.definition}: a key with an expression cannot be declared, and the table is read as a plain one`,
      )
      return entry
    }
    const own = partitioned.partitions.filter((r) => r.table === name)
    for (const r of own) {
      if (!r.nested) continue
      warnings.push(
        `partition "${r.name}" of "${target(schema, name)}" is partitioned itself; its partitions are left out`,
      )
    }
    return {
      ...entry,
      partitionBy: partitionByOf(key),
      partitions: Object.fromEntries(
        own.map((r) => [
          r.namespace === schema ? r.name : `${r.namespace}.${r.name}`,
          parsePartitionBound(r.bound),
        ]),
      ),
    }
  })

  return {
    dialect: "pg",
    tables: out,
    ...objects,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

interface TableKeys {
  primaryKey?: { name: string; columns: string[] }
  uniques: {
    name: string
    columns: string[]
    nullsNotDistinct: boolean
    deferrable?: { readonly initiallyDeferred: boolean }
  }[]
  foreignKeys: {
    name: string
    columns: string[]
    references: { table: string; columns: string[] }
    onDelete: string
    onUpdate: string
    deferrable?: { readonly initiallyDeferred: boolean }
  }[]
}

const FK_ACTIONS: Readonly<Record<string, string>> = {
  a: "NO ACTION",
  r: "RESTRICT",
  c: "CASCADE",
  n: "SET NULL",
  d: "SET DEFAULT",
}

async function readKeys(
  driver: Driver,
  schema: string,
  target: (ns: string, table: string) => string,
): Promise<{
  tables: Map<string, TableKeys>
  excluded: { name: string; table: string }[]
  deferrablePrimary: { name: string; table: string }[]
}> {
  const rows = (await driver.query(
    `SELECT r.relname AS tbl, k.conname AS name, k.contype::text AS kind,
            ARRAY(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY u(num, ord)
                    JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.num
                   ORDER BY u.ord) AS cols,
            fr.relname AS ref_table, fn.nspname AS ref_ns,
            ARRAY(SELECT a.attname::text FROM unnest(k.confkey) WITH ORDINALITY u(num, ord)
                    JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.num
                   ORDER BY u.ord) AS ref_cols,
            k.confdeltype::text AS on_delete, k.confupdtype::text AS on_update,
            k.condeferrable AS deferrable, k.condeferred AS deferred,
            COALESCE(ix.indnullsnotdistinct, false) AS nulls_not_distinct
       FROM pg_constraint k
       JOIN pg_class r ON r.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = r.relnamespace
       LEFT JOIN pg_index ix ON ix.indexrelid = k.conindid AND k.contype = 'u'
       LEFT JOIN pg_class fr ON fr.oid = k.confrelid
       LEFT JOIN pg_namespace fn ON fn.oid = fr.relnamespace
      WHERE n.nspname = $1 AND k.contype IN ('p', 'u', 'f', 'x') AND k.conparentid = 0
      ORDER BY r.relname, k.conname`,
    [schema],
  )) as {
    tbl: string
    name: string
    kind: "p" | "u" | "f" | "x"
    cols: string[]
    ref_table: string | null
    ref_ns: string | null
    ref_cols: string[]
    on_delete: string
    on_update: string
    deferrable: boolean
    deferred: boolean
    nulls_not_distinct: boolean
  }[]
  const tables = new Map<string, TableKeys>()
  const excluded: { name: string; table: string }[] = []
  const deferrablePrimary: { name: string; table: string }[] = []
  for (const r of rows) {
    let t = tables.get(r.tbl)
    if (t === undefined) {
      t = { uniques: [], foreignKeys: [] }
      tables.set(r.tbl, t)
    }
    const columns = [...r.cols]
    const deferral = r.deferrable ? { deferrable: { initiallyDeferred: r.deferred } } : {}
    if (r.kind === "p") {
      t.primaryKey = { name: r.name, columns }
      if (r.deferrable) deferrablePrimary.push({ name: r.name, table: r.tbl })
    } else if (r.kind === "u") {
      t.uniques.push({ name: r.name, columns, nullsNotDistinct: r.nulls_not_distinct, ...deferral })
    } else if (r.kind === "x") excluded.push({ name: r.name, table: r.tbl })
    else {
      t.foreignKeys.push({
        name: r.name,
        columns,
        references: { table: target(r.ref_ns!, r.ref_table!), columns: [...r.ref_cols] },
        onDelete: FK_ACTIONS[r.on_delete] ?? "NO ACTION",
        onUpdate: FK_ACTIONS[r.on_update] ?? "NO ACTION",
        ...deferral,
      })
    }
  }
  return { tables, excluded, deferrablePrimary }
}

/**
 * The constraints a table declares at table level: composite keys, and a single-column UNIQUE or
 * FOREIGN KEY whose name is not the one its column would give it. The primary key is always set.
 */
function buildConstraints(
  table: string,
  keys: TableKeys | undefined,
  checks: readonly { name: string; expression: string }[] | undefined,
): IntrospectedConstraints | undefined {
  const pk = keys?.primaryKey
  const uniques = (keys?.uniques ?? []).filter(
    (u) =>
      u.columns.length > 1 ||
      !isDefaultName(u.name, table, u.columns[0]!, "unique") ||
      (pk?.columns.length === 1 && pk.columns[0] === u.columns[0]),
  )
  const foreignKeys = (keys?.foreignKeys ?? []).filter(
    (f) => f.columns.length > 1 || !isDefaultName(f.name, table, f.columns[0]!, "foreign_key"),
  )
  if (pk === undefined && uniques.length === 0 && !checks?.length && foreignKeys.length === 0) {
    return undefined
  }
  return {
    ...(pk === undefined
      ? {}
      : { primaryKey: pk.columns.length === 1 ? { columns: pk.columns } : pk }),
    ...(uniques.length === 0
      ? {}
      : {
          uniques: uniques.map(({ nullsNotDistinct, ...u }) =>
            nullsNotDistinct ? { ...u, nullsNotDistinct } : u,
          ),
        }),
    ...(checks === undefined || checks.length === 0 ? {} : { checks }),
    ...(foreignKeys.length === 0 ? {} : { foreignKeys }),
  }
}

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

const PG_FACTORIES: Readonly<Record<string, string>> = {
  smallint: "smallint",
  integer: "integer",
  bigint: "bigint",
  real: "real",
  "double precision": "doublePrecision",
  boolean: "boolean",
  "character varying": "varchar",
  text: "text",
  "timestamp without time zone": "timestamp",
  "timestamp with time zone": "timestamptz",
  date: "date",
  "time without time zone": "time",
  interval: "interval",
  uuid: "uuid",
  json: "json",
  jsonb: "jsonb",
  bytea: "bytea",
  numeric: "numeric",
  inet: "inet",
  cidr: "cidr",
  macaddr: "macaddr",
  tsvector: "tsvector",
  int4range: "int4range",
  int8range: "int8range",
  numrange: "numrange",
  tsrange: "tsrange",
  tstzrange: "tstzrange",
  daterange: "daterange",
  int4multirange: "int4multirange",
  int8multirange: "int8multirange",
  nummultirange: "nummultirange",
  tsmultirange: "tsmultirange",
  tstzmultirange: "tstzmultirange",
  datemultirange: "datemultirange",
}

const PG_SIZED: Readonly<Record<string, string>> = {
  "character varying": "varchar",
  character: "char",
  numeric: "numeric",
  vector: "vector",
}

const EXTENSION_TYPES = new Set(["citext", "geography", "geometry"])

const SPATIAL = /^(geometry|geography)\(([A-Za-z]+)(?:,(\d+))?\)$/

/** The factory that prints exactly the type `format_type` reports, or the type itself. */
function mapPgType(udt: string, ownsSequence: boolean, formatted: string | null): ReadType {
  if (ownsSequence) {
    if (udt === "int2") return { dataType: "smallserial", customType: "smallserial" }
    if (udt === "int4") return { dataType: "serial" }
    if (udt === "int8") return { dataType: "bigserial" }
  }
  const type = (formatted ?? udt).replace(
    /^"?[A-Za-z_][A-Za-z0-9_]*"?\.(?=vector\b|citext$|geometry\b|geography\b)/,
    "",
  )
  if (EXTENSION_TYPES.has(type)) return { dataType: type }
  const spatial = SPATIAL.exec(type)
  if (spatial !== null && isSpatialShape(spatial[2])) {
    return { dataType: spatial[1]!, typeArgs: [spatial[2], Number(spatial[3] ?? 0)] }
  }
  const factory = Object.hasOwn(PG_FACTORIES, type) ? PG_FACTORIES[type] : undefined
  if (factory !== undefined) return { dataType: factory }
  const sized = /^([a-z ]+)\((\d+(?:,\d+)?)\)$/.exec(type)
  if (sized !== null && Object.hasOwn(PG_SIZED, sized[1]!)) {
    return { dataType: PG_SIZED[sized[1]!]!, typeArgs: sized[2]!.split(",").map(Number) }
  }
  const qualified = /^([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(type)
  return ownType(udt, qualified === null ? type : `"${qualified[1]}"."${qualified[2]}"`)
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
    nulls_not_distinct: boolean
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
    idx.undeclarable = "it has operator class parameters"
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
  if (r.is_unique && r.nulls_not_distinct) idx.undeclarable = "it is NULLS NOT DISTINCT"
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
