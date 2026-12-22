import { InvalidConfigError } from "../errors.ts"
import { INTEGER_KEY } from "../schema/fts5.ts"
import { camel, roundTrips, snake as snakeOf } from "../schema/name-map.ts"
import { resolveRole, TABLE_PRIVILEGES } from "../schema/role.ts"
import { resolveSequence } from "../schema/sequence.ts"
import { joinTableKey, splitTableKey } from "../schema/table-key.ts"
import type { Fts5Options } from "../schema/table.ts"
import type {
  IntrospectedColumn,
  IntrospectedEnum,
  IntrospectedFunction,
  IntrospectedGrant,
  IntrospectedPolicy,
  IntrospectedRole,
  IntrospectedSchema,
  IntrospectedSequence,
  IntrospectedTable,
  IntrospectedTrigger,
} from "./types.ts"

type Dialect = IntrospectedSchema["dialect"]

/**
 * Options for {@link generateSchemaCode}.
 */
export interface GenerateOptions {
  /** Name of the exported const. Defaults to `tables`. */
  readonly varName?: string
  /** Preface every line with this many spaces. Defaults to 0. */
  readonly indent?: number
  /** Emit `import { … } from "sumak"` at the top. Default: true. */
  readonly includeImport?: boolean
  /**
   * How column keys are written. `"auto"` emits `casing: "snake_case"` and camelCase keys when
   * every column round-trips through it, else the database names; `"snake_case"` always
   * emits camelCase keys, with `.name()` on each column that does not round-trip; `"none"`
   * emits the database names. Default: `"auto"`.
   */
  readonly casing?: "auto" | "snake_case" | "none"
  /**
   * The TypeScript type of a `json` or `jsonb` column: the key is `table.column` in database
   * names (`namespace.table.column` outside the first namespace), the value `Type from module`.
   * The column is written `jsonb<Type>()` and the module gets one `import type` line.
   *
   * ```ts
   * import { generateSchemaCode } from "sumak/introspect"
   * import type { IntrospectedSchema } from "sumak/introspect"
   *
   * declare const live: IntrospectedSchema
   * generateSchemaCode(live, {
   *   types: { "users.preferences": "UserPreferences from ./types" },
   * })
   * ```
   */
  readonly types?: Readonly<Record<string, string>>
  /**
   * Called once for each thing the output does not declare as the database has it: a `// TODO:`
   * comment, a `customType`, or an object left out.
   */
  readonly onWarning?: (message: string) => void
}

type Keys = ReadonlyMap<string, ReadonlyMap<string, string>>

interface Naming {
  readonly snake: boolean
  readonly keys: Keys
}

function naming(schema: IntrospectedSchema, option: "auto" | "snake_case" | "none"): Naming {
  const columns = schema.tables.flatMap((t) => t.columns.map((c) => c.name))
  const snake =
    option === "snake_case" ||
    (option === "auto" && columns.every(roundTrips) && columns.some((name) => camel(name) !== name))
  const keys = new Map<string, ReadonlyMap<string, string>>()
  for (const t of schema.tables) {
    const own = new Map<string, string>()
    const taken = new Set<string>()
    for (const c of t.columns) {
      let key = snake ? camel(c.name) : c.name
      if (taken.has(key)) key = c.name
      taken.add(key)
      own.set(c.name, key)
    }
    keys.set(t.name, own)
  }
  return { snake, keys }
}

/** The database name behind each column key `generateSchemaCode` writes, by table key. */
export function generatedColumns(
  input: IntrospectedSchema,
): Record<string, Record<string, string>> {
  const { keys } = naming(qualifyTables(liftOneOf(input)), "auto")
  return Object.fromEntries(
    [...keys].map(([table, own]) => [
      table,
      Object.fromEntries([...own].map(([column, key]) => [key, column])),
    ]),
  )
}

function keyOf(names: Naming, table: string, column: string): string {
  return names.keys.get(table)?.get(column) ?? column
}

/**
 * Emit TypeScript source code for a sumak `tables` object equivalent
 * to the introspected schema. The output is meant to be written to a
 * file and committed — it's the schema-as-code mirror of what's
 * currently in the database.
 *
 * Supported in the output:
 *  - Column factory per known data type (`serial()`, `text()`, …).
 *  - Modifiers: `.primaryKey()`, `.notNull()` (a nullable column has no modifier), `.unique()`,
 *    `.references(table, column)`.
 *  - DEFAULT: number, string (PG `'x'::text` casts included), boolean and
 *    NULL literals become `.defaultTo(<literal>)`. The now() /
 *    CURRENT_TIMESTAMP / gen_random_uuid() family of each dialect becomes
 *    `.defaultTo(sql\`…\`)` and adds `import { sql } from "sumak"`.
 *    serial / bigserial defaults are implied by the factory.
 *  - Composite primary keys and CHECK constraints: the table is emitted as
 *    `defineTable(name, columns, { constraints })` with `primaryKey` and
 *    `checks` (raw SQL expressions as the catalog reports them), `uniques` and `foreignKeys`
 *    (composite ones, and those whose name is not the one their column gives them). Indexes
 *    are written in `indexes`.
 *  - A SQLite FTS5 table is `fts5(name, columns, options)`; the triggers it creates itself are not
 *    listed.
 *  - The `partitionBy` and `partitions` of a PostgreSQL partitioned table.
 *  - A generated column is `.generatedAlwaysAs(sql\`…\`)`, a column comment `.comment(…)` with
 *    the same text as a JSDoc block above the column.
 *
 *  - When the schema carries enums, views, functions, triggers, row level
 *    security or policies, the output is a `defineSchema({ tables, enums })` module
 *    chained with `.functions()`, `.views()`, `.triggers()`, `.rls()` and `.policies()`.
 *    Enums become `namedEnum(...)` constants and their columns `<enum>.column()`.
 *    Views, function bodies, trigger bodies, trigger WHEN and policy USING / WITH CHECK are the SQL
 *    text the catalog reports, emitted as `fromSql(sql\`…\`)`, `sql\`…\`` or
 *    `.rawBody(…)` — plpgsql is never turned back into the typed builder, and a view
 *    read from the catalog has untyped rows. A materialized view is `materialized(fromSql(…))`
 *    with its indexes. A trigger on a table the schema does
 *    not have is left out with a TODO.
 *
 * Not supported:
 *  - A DEFAULT that is not one of the forms above is left out and a
 *    `// TODO: DEFAULT <expr>` comment follows the column.
 *  - An index the schema cannot declare is left out with a `// TODO:` comment.
 *
 * Throws {@link InvalidConfigError} when an entry of `types` names no JSON column or does not parse.
 */
export function generateSchemaCode(input: IntrospectedSchema, opts: GenerateOptions = {}): string {
  const schema = qualifyTables(liftOneOf(input))
  const indent = " ".repeat(opts.indent ?? 0)
  const includeImport = opts.includeImport ?? true
  const names = naming(schema, opts.casing ?? "auto")
  const jsonTypes = resolveTypes(schema, opts.types ?? {})
  const namespaces = [
    ...new Set([
      ...(schema.schemas ?? []),
      ...schema.tables.flatMap((t) =>
        Object.keys(t.partitions ?? {}).flatMap((name) => splitTableKey(name).schema ?? []),
      ),
    ]),
  ]
  const sequences = schema.sequences ?? []
  const roles = schema.roles ?? []
  const grants = schema.grants ?? []
  const hasObjects =
    names.snake ||
    namespaces.length > 0 ||
    sequences.length > 0 ||
    roles.length > 0 ||
    grants.length > 0 ||
    (schema.enums?.length ?? 0) > 0 ||
    (schema.views?.length ?? 0) > 0 ||
    (schema.functions?.length ?? 0) > 0 ||
    (schema.triggers?.length ?? 0) > 0 ||
    Object.keys(schema.rls ?? {}).length > 0 ||
    (schema.policies?.length ?? 0) > 0
  const varName = opts.varName ?? (hasObjects ? "schema" : "tables")

  const usedFactories = new Set<string>()
  const warn = opts.onWarning ?? (() => {})
  const usage: Usage = { sql: false, ddl: new Set(), customs: new Map(), jsonTypes, warn }
  const enumConsts = enumConstNames(schema.enums ?? [])

  if (!hasObjects) {
    const tableBlocks = renderTables(schema, indent, usedFactories, usage, enumConsts, names)
    const importLine = includeImport ? renderImports(usedFactories, usage) : ""
    const customs = customTypeLines(usage, indent, schema.dialect)
    return (
      `${importLine}${customs.length > 0 ? `${customs.join("\n")}\n\n` : ""}${indent}export const ${varName} = {\n` +
      `${tableBlocks.join("\n")}\n` +
      `${indent}} as const\n`
    )
  }

  usedFactories.add("defineSchema")
  const tableBlocks = renderTables(schema, indent + "  ", usedFactories, usage, enumConsts, names)
  const body: string[] = [
    ...(names.snake ? [`${indent}  casing: "snake_case",`] : []),
    ...(namespaces.length > 0 ? [`${indent}  schemas: ${str(namespaces)},`] : []),
    `${indent}  tables: {`,
    ...tableBlocks,
    `${indent}  },`,
  ]
  if (sequences.length > 0) {
    usedFactories.add("sequence")
    body.push(`${indent}  sequences: {`)
    for (const sq of sequences) body.push(...renderSequence(sq, indent + "    ", usage))
    body.push(`${indent}  },`)
  }
  if (roles.length > 0) {
    usedFactories.add("role")
    body.push(`${indent}  roles: {`)
    for (const r of roles) body.push(`${indent}    ${identifier(r.name)}: ${renderRole(r)},`)
    body.push(`${indent}  },`)
  }
  if (grants.length > 0) {
    usedFactories.add("grant")
    body.push(`${indent}  grants: [`)
    for (const g of grants) body.push(`${indent}    ${renderGrant(g)},`)
    body.push(`${indent}  ],`)
  }

  const enums = schema.enums ?? []
  const preamble: string[] = customTypeLines(usage, indent, schema.dialect)
  if (preamble.length > 0) preamble.push("")
  if (enums.length > 0) {
    usedFactories.add("namedEnum")
    for (const e of enums) {
      preamble.push(
        `${indent}const ${enumConsts.get(e.name)!} = namedEnum(${str(e.name)}, ${str(e.values)})`,
      )
    }
    preamble.push("")
    body.push(`${indent}  enums: [${enums.map((e) => enumConsts.get(e.name)!).join(", ")}],`)
  }
  const chain: string[] = []
  const leftOut = (what: string): void => {
    chain.push(`${indent}  // TODO: ${what}`)
    warn(what)
  }
  const functions = schema.functions ?? []
  const functionKeys = functionKeyNames(functions)
  if (functions.length > 0) {
    usage.ddl.add("createFunction")
    chain.push(`${indent}  .functions(() => ({`)
    functions.forEach((f, i) =>
      chain.push(...renderFunction(f, functionKeys[i]!, indent + "    ", usage)),
    )
    chain.push(`${indent}  }))`)
  }
  const allViews = schema.views ?? []
  const views = allViews.filter((v) => v.schema === undefined)
  if (views.length > 0) {
    const helpers = views.some((v) => v.materialized) ? "fromSql, materialized" : "fromSql"
    chain.push(`${indent}  .views(({ ${helpers} }) => ({`)
    for (const v of views) {
      const query = `fromSql(${sqlTemplate(v.definition, usage)})`
      const indexes = renderIndexes(v, `${indent}      `, names, usage)
      const key = `${indent}    ${identifier(v.name)}`
      if (!v.materialized) chain.push(`${key}: ${query},`)
      else if (indexes.length === 0) chain.push(`${key}: materialized(${query}),`)
      else chain.push(`${key}: materialized(${query}, {`, ...indexes, `${indent}    }),`)
    }
    chain.push(`${indent}  }))`)
  }
  for (const v of allViews) {
    if (v.schema !== undefined) {
      leftOut(
        `view ${str(v.name)} left out: a view in the namespace ${str(v.schema)} cannot be declared in defineSchema`,
      )
    }
  }
  const tableNames = new Set(schema.tables.map((t) => t.name))
  const triggers = schema.triggers ?? []
  const tableOf = (o: { schema?: string; table: string }): string => joinTableKey(o.schema, o.table)
  const keptTriggers = triggers.filter((t) => tableNames.has(tableOf(t)))
  if (keptTriggers.length > 0) {
    chain.push(`${indent}  .triggers(({ createTrigger }) => [`)
    for (const t of keptTriggers)
      chain.push(
        ...renderTrigger(t, functions, functionKeys, indent + "    ", usage, names, schema.dialect),
      )
    chain.push(`${indent}  ])`)
  }
  for (const t of triggers) {
    if (!tableNames.has(tableOf(t))) {
      leftOut(
        `trigger ${str(t.name)} on ${str(tableOf(t))} left out: it is not a table of this schema`,
      )
    }
  }
  const rls = Object.entries(schema.rls ?? {}).filter(([table]) => tableNames.has(table))
  if (rls.length > 0) {
    chain.push(
      `${indent}  .rls({ ${rls.map(([table, mode]) => `${identifier(table)}: ${str(mode)}`).join(", ")} })`,
    )
  }
  const rlsTables = new Set(rls.map(([table]) => table))
  const policies = schema.policies ?? []
  const listedRoles = new Set(roles.map((r) => r.name))
  const namesUnlisted = (p: IntrospectedPolicy): string[] =>
    roles.length === 0 ? [] : p.roles.filter((r) => !listedRoles.has(r))
  const kept = policies.filter((p) => rlsTables.has(tableOf(p)) && namesUnlisted(p).length === 0)
  if (kept.length > 0) {
    chain.push(`${indent}  .policies(({ createPolicy }) => [`)
    for (const p of kept) chain.push(...renderPolicy(p, indent + "    ", usage))
    chain.push(`${indent}  ])`)
  }
  for (const p of policies) {
    if (!rlsTables.has(tableOf(p))) {
      leftOut(
        `policy ${str(p.name)} on ${str(tableOf(p))} left out: row level security is not enabled on the table`,
      )
    } else if (namesUnlisted(p).length > 0) {
      leftOut(
        `policy ${str(p.name)} on ${str(tableOf(p))} left out: it is to ${namesUnlisted(p)
          .map((r) => str(r))
          .join(
            ", ",
          )}, which ${namesUnlisted(p).length === 1 ? "is" : "are"} not in roles (pass ${namesUnlisted(p).length === 1 ? "it" : "them"} to introspect's roles option)`,
      )
    }
  }

  const importLine = includeImport ? renderImports(usedFactories, usage) : ""
  const pre = preamble.length > 0 ? `${preamble.join("\n")}\n` : ""
  const tail = chain.length > 0 ? `\n${chain.join("\n")}` : ""
  return (
    `${importLine}${pre}${indent}export const ${varName} = defineSchema({\n` +
    `${body.join("\n")}\n` +
    `${indent}})${tail}\n`
  )
}

const TEXT_FACTORIES = new Set(["text", "varchar", "char"])

/** The values of a CHECK of the shape `oneOf` prints, or as PostgreSQL deparses it; `undefined` for any other text. */
function oneOfValues(expression: string, column: string): string[] | undefined {
  const values: string[] = []
  const skeleton = expression
    .replace(/^\s*CHECK\b/i, "")
    .replace(/'((?:[^']|'')*)'/g, (_, value: string) => {
      values.push(value.replaceAll("''", "'"))
      return "\u0001"
    })
    .replace(/::(?:character varying|[a-z_]+)(?:\[\])?/gi, "")
    .replace(/[\s()"]/g, "")
  const named = column.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const shape = new RegExp(`^${named}(?:IN|=ANYARRAY\\[)\u0001(?:,\u0001)*\\]?$`)
  return shape.test(skeleton) && values.length > 0 ? values : undefined
}

/** A CHECK named for its column and holding it to a list of values becomes the column's `.oneOf()`. */
function liftOneOf(schema: IntrospectedSchema): IntrospectedSchema {
  if (schema.dialect !== "pg" && schema.dialect !== "sqlite") return schema
  return {
    ...schema,
    tables: schema.tables.map((t) => {
      const checks = t.constraints?.checks ?? []
      const lifted = new Map<string, string[]>()
      const consumed = new Set<(typeof checks)[number]>()
      for (const c of t.columns) {
        if (
          !TEXT_FACTORIES.has(c.dataType) ||
          c.arrayDims !== undefined ||
          c.enumName !== undefined
        ) {
          continue
        }
        const wanted = `${t.name}_${c.name}_check`
        const check = checks.find((k) => k.name === wanted)
        const values = check === undefined ? undefined : oneOfValues(check.expression, c.name)
        if (check !== undefined && values !== undefined) {
          lifted.set(c.name, values)
          consumed.add(check)
        }
      }
      if (lifted.size === 0) return t
      const rest = checks.filter((k) => !consumed.has(k))
      const { checks: _checks, ...constraints } = t.constraints ?? {}
      const { constraints: _all, ...table } = t
      return {
        ...table,
        columns: t.columns.map((c) =>
          lifted.has(c.name) ? { ...c, oneOf: lifted.get(c.name)! } : c,
        ),
        ...(rest.length > 0 || Object.keys(constraints).length > 0
          ? { constraints: { ...constraints, ...(rest.length > 0 ? { checks: rest } : {}) } }
          : {}),
      }
    }),
  }
}

function qualifyTables(schema: IntrospectedSchema): IntrospectedSchema {
  const listed = schema.schemas ?? []
  if (listed.length === 0) return schema
  return {
    ...schema,
    tables: schema.tables.map((t) => {
      if (t.schema === undefined || !listed.includes(t.schema)) return t
      const { schema: _namespace, ...rest } = t
      return { ...rest, name: `${t.schema}.${t.name}` }
    }),
  }
}

function renderRole(r: IntrospectedRole): string {
  const defaults = resolveRole({})
  const fields: string[] = []
  for (const key of [
    "login",
    "superuser",
    "createdb",
    "createrole",
    "inherit",
    "replication",
    "bypassrls",
    "connectionLimit",
  ] as const) {
    if (r[key] !== defaults[key]) fields.push(`${key}: ${String(r[key])}`)
  }
  return `role(${fields.length === 0 ? "" : `{ ${fields.join(", ")} }`})`
}

function renderGrant(g: IntrospectedGrant): string {
  const key = g.schema === undefined ? g.table : `${g.schema}.${g.table}`
  const all = TABLE_PRIVILEGES.every((p) => g.privileges.includes(p))
  const privileges = all
    ? str("ALL")
    : g.privileges.length === 1
      ? str(g.privileges[0]!)
      : str([...g.privileges])
  return `grant(${privileges}, ${str(key)}).to(${str(g.role)})`
}

function renderSequence(sq: IntrospectedSequence, indent: string, usage: Usage): string[] {
  const key = sq.schema === undefined ? sq.name : `${sq.schema}.${sq.name}`
  const defaults = resolveSequence({ increment: Number(sq.increment), as: sq.dataType })
  const fields: string[] = []
  const todo: string[] = []
  const numeric = (name: string, value: string, fallback: bigint): void => {
    if (BigInt(Number(value)) === fallback) return
    if (Number.isSafeInteger(Number(value))) fields.push(`${name}: ${value}`)
    else todo.push(`${name} ${value} is beyond a safe integer`)
  }
  if (sq.dataType !== "bigint") fields.push(`as: ${str(sq.dataType)}`)
  numeric("start", sq.start, defaults.start)
  numeric("increment", sq.increment, 1n)
  numeric("minValue", sq.minValue, defaults.min)
  numeric("maxValue", sq.maxValue, defaults.max)
  numeric("cache", sq.cache, 1n)
  if (sq.cycle) fields.push("cycle: true")
  for (const t of todo) usage.warn(`sequence ${str(key)}: ${t}`)
  const note = todo.length > 0 ? ` // TODO: ${todo.join("; ")}` : ""
  return [
    `${indent}${identifier(key)}: sequence(${fields.length === 0 ? "" : `{ ${fields.join(", ")} }`}),${note}`,
  ]
}

interface Usage {
  sql: boolean
  ddl: Set<string>
  customs: Map<string, string>
  jsonTypes: ReadonlyMap<string, JsonType>
  warn: (message: string) => void
}

interface JsonType {
  readonly name: string
  readonly from: string
}

function resolveTypes(
  schema: IntrospectedSchema,
  types: Readonly<Record<string, string>>,
): Map<string, JsonType> {
  const columns = new Map<string, IntrospectedColumn>(
    schema.tables.flatMap((t) => t.columns.map((c) => [`${t.name}.${c.name}`, c] as const)),
  )
  const out = new Map<string, JsonType>()
  const modules = new Map<string, string>()
  for (const [key, value] of Object.entries(types)) {
    const refuse = (why: string): never => {
      throw new InvalidConfigError(`types: ${str(key)} ${why}`, "types")
    }
    const column = columns.get(key)
    if (column === undefined) return refuse("names no introspected column; the key is table.column")
    if (column.customType !== undefined || !/^jsonb?$/.test(column.dataType)) {
      return refuse(
        `is a ${column.customType ?? column.dataType} column; only json and jsonb take a type`,
      )
    }
    const m = typeof value === "string" ? /^([A-Za-z_$][\w$]*) from (\S+)$/.exec(value) : null
    if (m === null) return refuse(`has the value ${str(value)}; write it as "Type from module"`)
    const [, name, from] = m as unknown as [string, string, string]
    const other = modules.get(name)
    if (other !== undefined && other !== from) {
      return refuse(
        `imports ${name} from ${str(from)}, and another entry imports it from ${str(other)}`,
      )
    }
    modules.set(name, from)
    out.set(key, { name, from })
  }
  return out
}

const PG_FACTORIES: ReadonlySet<string> = new Set([
  "cidr",
  "citext",
  "datemultirange",
  "daterange",
  "geography",
  "geometry",
  "inet",
  "int4multirange",
  "int4range",
  "int8multirange",
  "int8range",
  "macaddr",
  "nummultirange",
  "numrange",
  "tsmultirange",
  "tsrange",
  "tstzmultirange",
  "tstzrange",
  "tsvector",
  "vector",
])

const DIALECT_FACTORIES: Readonly<Record<string, ReadonlySet<string>>> = {
  "sumak/pg": PG_FACTORIES,
  "sumak/mysql": new Set(["decimal", "mediumint", "tinyint", "year"]),
  "sumak/sqlite": new Set(["blob", "fts5"]),
  "sumak/mssql": new Set(["datetime2", "money", "nvarchar"]),
}

const IMPORTED_NAMES: ReadonlySet<string> = new Set([
  "bigint",
  "bigserial",
  "boolean",
  "bytea",
  "char",
  "customType",
  "date",
  "defineSchema",
  "defineTable",
  "doublePrecision",
  "integer",
  "interval",
  "json",
  "jsonb",
  "namedEnum",
  "numeric",
  "real",
  "serial",
  "smallint",
  "sql",
  "text",
  "time",
  "timestamp",
  "timestamptz",
  "uuid",
  "varchar",
])

function customName(usage: Usage, type: string, dialect: Dialect): string {
  const known = usage.customs.get(type)
  if (known !== undefined) return known
  let name = type.replace(/[^A-Za-z0-9_]/g, "_").replace(/^(\d)/, "_$1")
  const taken = new Set(usage.customs.values())
  while (
    taken.has(name) ||
    IMPORTED_NAMES.has(name) ||
    DIALECT_FACTORIES[`sumak/${dialect}`]?.has(name)
  ) {
    name += "_"
  }
  usage.customs.set(type, name)
  return name
}

/** The types whose values the drivers read as a `Date`. */
const DATE_CUSTOMS: Readonly<Record<Dialect, RegExp>> = {
  pg: /^timestamp\b/i,
  mysql: /^(?:datetime|timestamp)\b/i,
  sqlite: /^$/,
  mssql: /^(?:datetime|datetime2|datetimeoffset|smalldatetime|time)\b/i,
}
/** `timestamp` is the old name of `rowversion` on SQL Server. */
const BINARY_CUSTOMS: Readonly<Partial<Record<Dialect, RegExp>>> = {
  mysql: /^(?:(?:tiny|medium)?blob|(?:var)?binary)\b/i,
  mssql: /^(?:(?:var)?binary|image|timestamp|rowversion)\b/i,
}

function customData(type: string, dialect: Dialect): string {
  if (DATE_CUSTOMS[dialect].test(type)) return "Date"
  if (BINARY_CUSTOMS[dialect]?.test(type)) return "Uint8Array"
  if (dialect === "mysql" && /^bigint\b/i.test(type)) return "bigint"
  if (dialect === "mssql" && /^(?:decimal|smallmoney)\b/i.test(type)) return "number"
  if (/^(?:tiny|small|medium)?int(?:eger)?\b|^(?:smallserial|float|double|real)\b/i.test(type)) {
    return "number"
  }
  return "string"
}

function customTypeLines(usage: Usage, indent: string, dialect: Dialect): string[] {
  return [...usage.customs].map(([type, name]) => {
    const data = customData(type, dialect)
    // mysql2 returns a number, or a string past 2^53.
    const codec =
      data === "bigint"
        ? `, codec: { name: ${str(type)}, encode: (v) => v, decode: (v) => BigInt(v as string | number) }`
        : ""
    return `${indent}const ${name} = customType<{ data: ${data} }>({ dataType: { ${dialect}: ${str(type)} }${codec} })`
  })
}

function renderImports(factories: ReadonlySet<string>, usage: Usage): string {
  const all = [...factories]
  const dialectOf = (f: string): string | undefined =>
    Object.entries(DIALECT_FACTORIES).find(([, set]) => set.has(f))?.[0]
  const main = [
    ...all.filter((f) => dialectOf(f) === undefined),
    ...(usage.sql ? ["sql"] : []),
    ...(usage.customs.size > 0 ? ["customType"] : []),
  ].sort()
  const dialectImports = Object.keys(DIALECT_FACTORIES)
    .map((entry) => [entry, all.filter((f) => dialectOf(f) === entry).sort()] as const)
    .filter(([, names]) => names.length > 0)
  const ddl = [...usage.ddl].sort()
  return (
    (main.length > 0 || dialectImports.length === 0
      ? `import { ${main.join(", ")} } from "sumak"\n`
      : "") +
    dialectImports
      .map(([entry, names]) => `import { ${names.join(", ")} } from "${entry}"\n`)
      .join("") +
    (ddl.length > 0 ? `import { ${ddl.join(", ")} } from "sumak/ddl"\n` : "") +
    renderTypeImports(usage.jsonTypes) +
    "\n"
  )
}

function renderTypeImports(types: ReadonlyMap<string, JsonType>): string {
  const modules = new Map<string, Set<string>>()
  for (const t of types.values())
    modules.set(t.from, (modules.get(t.from) ?? new Set()).add(t.name))
  return [...modules.keys()]
    .sort()
    .map(
      (from) => `import type { ${[...modules.get(from)!].sort().join(", ")} } from ${str(from)}\n`,
    )
    .join("")
}

function commentLines(comment: string, indent: string): string[] {
  const lines = comment.replaceAll("*/", "*\\/").split(/\r\n|\r|\n/)
  if (lines.length === 1) return [`${indent}/** ${lines[0]} */`]
  return [`${indent}/**`, ...lines.map((l) => `${indent} * ${l}`.trimEnd()), `${indent} */`]
}

function renderTables(
  schema: IntrospectedSchema,
  indent: string,
  usedFactories: Set<string>,
  usage: Usage,
  enumConsts: ReadonlyMap<string, string>,
  names: Naming,
): string[] {
  const tableBlocks: string[] = []
  for (const t of schema.tables) {
    const lines: string[] = []
    const compositePk =
      t.constraints?.primaryKey && t.constraints.primaryKey.columns.length > 1
        ? t.constraints.primaryKey
        : undefined
    const checks = t.constraints?.checks ?? []
    const wrapped =
      compositePk !== undefined ||
      checks.length > 0 ||
      (t.constraints?.uniques?.length ?? 0) > 0 ||
      (t.constraints?.foreignKeys?.length ?? 0) > 0 ||
      (t.indexes?.length ?? 0) > 0 ||
      t.strict === true ||
      t.withoutRowid === true ||
      t.partitionBy !== undefined
    if (t.fts5 !== undefined) {
      usedFactories.add("fts5")
      lines.push(`${indent}  ${identifier(t.name)}: fts5(${str(t.name)}, {`)
    } else if (wrapped) {
      usedFactories.add("defineTable")
      lines.push(`${indent}  ${identifier(t.name)}: defineTable(${str(t.name)}, {`)
    } else {
      lines.push(`${indent}  ${identifier(t.name)}: {`)
    }
    for (const c of t.columns) {
      const inCompositePk = compositePk?.columns.includes(c.name) ?? false
      const { code, factory, todo } = renderColumn(
        c,
        schema.dialect,
        inCompositePk,
        usage,
        enumConsts,
        names,
        t,
      )
      if (c.comment !== undefined) lines.push(...commentLines(c.comment, `${indent}    `))
      if (todo !== undefined) usage.warn(`column ${str(`${t.name}.${c.name}`)}: ${todo}`)
      if (factory !== undefined) usedFactories.add(factory)
      lines.push(
        `${indent}    ${identifier(keyOf(names, t.name, c.name))}: ${code},${todo ? ` // TODO: ${todo}` : ""}`,
      )
    }
    if (t.fts5 !== undefined) {
      const options = searchOptions(t.name, t.fts5, schema.tables, names)
      const given = options.length === 0 ? "" : `, { ${options.join(", ")} }`
      lines.push(`${indent}  }${given}),`)
    } else if (wrapped) {
      lines.push(...renderTableOptions(t, compositePk, indent, names, usage))
      lines.push(`${indent}  }),`)
    } else {
      lines.push(`${indent}  },`)
    }
    tableBlocks.push(lines.join("\n"))
  }
  return tableBlocks
}

function searchOptions(
  table: string,
  { content, contentRowid, unindexed, tokenize, prefix, ...rest }: Fts5Options,
  tables: readonly IntrospectedTable[],
  names: Naming,
): string[] {
  const out: string[] = []
  if (content !== undefined) out.push(`content: ${str(content)}`)
  if (content !== undefined && contentRowid !== undefined) {
    const keys = tables.find((t) => t.name === content)?.columns.filter((c) => c.isPrimaryKey) ?? []
    const isDefault =
      keys.length === 1 && keys[0]!.name === contentRowid && INTEGER_KEY.test(keys[0]!.dataType)
    if (!isDefault) out.push(`contentRowid: ${str(keyOf(names, content, contentRowid))}`)
  }
  if (unindexed !== undefined) {
    out.push(`unindexed: [${unindexed.map((c) => str(keyOf(names, table, c))).join(", ")}]`)
  }
  if (tokenize !== undefined) out.push(`tokenize: ${str(tokenize)}`)
  if (prefix !== undefined) out.push(`prefix: [${prefix.join(", ")}]`)
  for (const [key, value] of Object.entries(rest)) out.push(`${key}: ${str(value)}`)
  return out
}

function enumConstNames(enums: readonly IntrospectedEnum[]): Map<string, string> {
  const out = new Map<string, string>()
  const taken = new Set<string>()
  for (const e of enums) {
    let name = `${e.name.replace(/[^A-Za-z0-9_]/g, "_").replace(/^(\d)/, "_$1")}Enum`
    while (taken.has(name)) name += "_"
    taken.add(name)
    out.set(e.name, name)
  }
  return out
}

/** A JSON string literal that is also safe inside a `//` comment: U+2028 and U+2029 end a comment line. */
function str(value: unknown): string {
  return (JSON.stringify(value) ?? "undefined")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029")
}

function templateText(text: string): string {
  return text
    .replaceAll("\\", "\\\\")
    .replaceAll("`", "\\`")
    .replaceAll("${", "\\${")
    .replaceAll("\r", "\\r")
}

function sqlTemplate(text: string, usage: Usage): string {
  usage.sql = true
  return `sql\`${templateText(text)}\``
}

/** The key each function has in `.functions()`: its name, with a number added to an overload. */
function functionKeyNames(functions: readonly IntrospectedFunction[]): string[] {
  const taken = new Set<string>()
  return functions.map((f) => {
    let key = f.name
    for (let n = 2; taken.has(key); n++) key = `${f.name}_${n}`
    taken.add(key)
    return key
  })
}

function renderFunction(
  f: IntrospectedFunction,
  key: string,
  indent: string,
  usage: Usage,
): string[] {
  usage.ddl.add("createFunction")
  const head = f.schema
    ? `createFunction(${str(f.name)}, ${str(f.schema)})`
    : `createFunction(${str(f.name)})`
  const lines = [`${indent}${identifier(key)}: ${head}`]
  if (f.args.length > 0) {
    usage.ddl.add("arg")
    const args = f.args.map((a) => {
      const options = [
        ...(a.default === undefined ? [] : [`default: ${sqlTemplate(a.default, usage)}`]),
        ...(a.mode === undefined ? [] : [`mode: ${str(a.mode)}`]),
      ]
      const opt = options.length > 0 ? `, { ${options.join(", ")} }` : ""
      return `${identifier(a.name)}: arg(${str(a.type)}${opt})`
    })
    lines.push(`${indent}  .args({ ${args.join(", ")} })`)
  }
  lines.push(`${indent}  .returns(${str(f.returns)})`)
  lines.push(`${indent}  .${f.language === "sql" ? "languageSql" : "languagePlpgsql"}()`)
  if (f.volatility) lines.push(`${indent}  .${f.volatility}()`)
  if (f.strict) lines.push(`${indent}  .strict()`)
  if (f.parallel) lines.push(`${indent}  .parallel(${str(f.parallel)})`)
  if (f.security) lines.push(`${indent}  .security(${str(f.security)})`)
  lines.push(`${indent}  .rawBody(\`${templateText(f.body)}\`)`)
  lines.push(`${indent}  .build(),`)
  return lines
}

const TIMING_METHOD = { BEFORE: "before", AFTER: "after", "INSTEAD OF": "insteadOf" } as const

function renderTrigger(
  t: IntrospectedTrigger,
  functions: readonly IntrospectedFunction[],
  functionKeys: readonly string[],
  indent: string,
  usage: Usage,
  names: Naming,
  dialect: Dialect,
): string[] {
  const table = joinTableKey(t.schema, t.table)
  const lines = [
    `${indent}createTrigger(${str(t.name)})`,
    `${indent}  .on(${str(table)})`,
    `${indent}  .${TIMING_METHOD[t.timing]}(${str(t.events[0])})`,
  ]
  if (t.events.length > 1 || t.updateOf) {
    const updateOf = t.updateOf
      ? `, { updateOf: ${str(t.updateOf.map((c) => keyOf(names, table, c)))} }`
      : ""
    lines.push(`${indent}  .withEvents(${str(t.events)}${updateOf})`)
  }
  lines.push(`${indent}  .${t.forEach === "ROW" ? "forEachRow" : "forEachStatement"}()`)
  if (t.when !== undefined) lines.push(`${indent}  .when(${sqlTemplate(t.when, usage)})`)
  if (t.body !== undefined) {
    lines.push(`${indent}  .body({ ${dialect}: ${sqlTemplate(t.body, usage)} })`)
    lines.push(`${indent}  .build(),`)
    return lines
  }
  const managed = functions.findIndex(
    (f) => f.name === t.functionName && f.schema === t.functionSchema,
  )
  const fn =
    managed >= 0
      ? str(functionKeys[managed])
      : t.functionSchema
        ? `{ name: ${str(t.functionName)}, schema: ${str(t.functionSchema)} }`
        : `{ name: ${str(t.functionName)} }`
  const fnArgs = (t.functionArgs ?? []).map((a) => `, ${str(a)}`).join("")
  lines.push(`${indent}  .executeFunction(${fn}${fnArgs})`)
  if (t.constraint) {
    lines.push(
      t.constraint.initiallyDeferred
        ? `${indent}  .deferrable({ initiallyDeferred: true })`
        : `${indent}  .deferrable()`,
    )
  }
  lines.push(`${indent}  .build(),`)
  return lines
}

function renderPolicy(p: IntrospectedPolicy, indent: string, usage: Usage): string[] {
  const lines = [
    `${indent}createPolicy(${str(p.name)})`,
    `${indent}  .on(${str(joinTableKey(p.schema, p.table))})`,
  ]
  if (!p.permissive) lines.push(`${indent}  .restrictive()`)
  if (p.command !== "ALL") lines.push(`${indent}  .for(${str(p.command)})`)
  if (p.roles.length > 0) lines.push(`${indent}  .to(${p.roles.map((r) => str(r)).join(", ")})`)
  if (p.using !== undefined) lines.push(`${indent}  .using(${sqlTemplate(p.using, usage)})`)
  if (p.withCheck !== undefined)
    lines.push(`${indent}  .withCheck(${sqlTemplate(p.withCheck, usage)})`)
  lines.push(`${indent}  .build(),`)
  return lines
}

function renderTableOptions(
  t: IntrospectedTable,
  compositePk: { readonly name?: string; readonly columns: readonly string[] } | undefined,
  indent: string,
  names: Naming,
  usage: Usage,
): string[] {
  const list = (table: string, columns: readonly string[]): string =>
    `[${columns.map((c) => str(keyOf(names, table, c))).join(", ")}]`
  const lines = [`${indent}  }, {`]
  if (t.strict) lines.push(`${indent}    strict: true,`)
  if (t.withoutRowid) lines.push(`${indent}    withoutRowid: true,`)
  if (t.partitionBy !== undefined) {
    const [strategy, columns] = Object.entries(t.partitionBy)[0]!
    lines.push(`${indent}    partitionBy: { ${strategy}: ${list(t.name, columns)} },`)
    lines.push(`${indent}    partitions: {`)
    for (const [name, def] of Object.entries(t.partitions ?? {})) {
      const fields = Object.entries(def).map(([key, value]) => `${key}: ${str(value)}`)
      const code = def === "default" ? str(def) : `{ ${fields.join(", ")} }`
      lines.push(`${indent}      ${identifier(name)}: ${code},`)
    }
    lines.push(`${indent}    },`)
  }
  const checks = t.constraints?.checks ?? []
  const uniques = t.constraints?.uniques ?? []
  const foreignKeys = t.constraints?.foreignKeys ?? []
  const indexes = renderIndexes(t, `${indent}    `, names, usage)
  if (!compositePk && checks.length + uniques.length + foreignKeys.length === 0) {
    return [...lines, ...indexes]
  }
  lines.push(`${indent}    constraints: {`)
  if (compositePk) {
    const cols = list(t.name, compositePk.columns)
    lines.push(
      compositePk.name
        ? `${indent}      primaryKey: { name: ${str(compositePk.name)}, columns: ${cols} },`
        : `${indent}      primaryKey: ${cols},`,
    )
  }
  if (uniques.length > 0) {
    lines.push(`${indent}      uniques: [`)
    for (const u of uniques) {
      const name = u.name ? `name: ${str(u.name)}, ` : ""
      const nulls = u.nullsNotDistinct ? ", nullsNotDistinct: true" : ""
      const deferral = u.deferrable ? `, deferrable: ${deferralCode(u.deferrable)}` : ""
      lines.push(
        `${indent}        { ${name}columns: ${list(t.name, u.columns)}${nulls}${deferral} },`,
      )
    }
    lines.push(`${indent}      ],`)
  }
  if (checks.length > 0) {
    lines.push(`${indent}      checks: [`)
    for (const ck of checks) {
      const name = ck.name ? `name: ${str(ck.name)}, ` : ""
      lines.push(`${indent}        { ${name}expression: ${str(ck.expression)} },`)
    }
    lines.push(`${indent}      ],`)
  }
  if (foreignKeys.length > 0) {
    lines.push(`${indent}      foreignKeys: [`)
    for (const f of foreignKeys) {
      lines.push(`${indent}        {`)
      if (f.name) lines.push(`${indent}          name: ${str(f.name)},`)
      lines.push(`${indent}          columns: ${list(t.name, f.columns)},`)
      lines.push(
        `${indent}          references: { table: ${str(f.references.table)}, columns: ${list(f.references.table, f.references.columns)} },`,
      )
      if (isAction(f.onDelete)) lines.push(`${indent}          onDelete: ${str(f.onDelete)},`)
      if (isAction(f.onUpdate)) lines.push(`${indent}          onUpdate: ${str(f.onUpdate)},`)
      if (f.deferrable) {
        lines.push(`${indent}          deferrable: ${deferralCode(f.deferrable)},`)
      }
      lines.push(`${indent}        },`)
    }
    lines.push(`${indent}      ],`)
  }
  lines.push(`${indent}    },`)
  return [...lines, ...indexes]
}

const isAction = (action: string | undefined): action is string =>
  action !== undefined && action !== "" && action !== "NO ACTION"

const deferralCode = (d: { readonly initiallyDeferred: boolean }): string =>
  d.initiallyDeferred ? "{ initiallyDeferred: true }" : "true"

function renderIndexes(
  t: Pick<IntrospectedTable, "name" | "indexes">,
  indent: string,
  names: Naming,
  usage: Usage,
): string[] {
  if (t.indexes === undefined || t.indexes.length === 0) return []
  const key = (column: string): string => str(keyOf(names, t.name, column))
  const lines = [`${indent}indexes: [`]
  for (const i of t.indexes) {
    if (i.undeclarable !== undefined) {
      const what = `index ${str(i.name)} on ${str(t.name)} left out: ${i.undeclarable.replace(/\s+/g, " ")}`
      lines.push(`${indent}  // TODO: ${what}`)
      usage.warn(what)
      continue
    }
    const columns = i.columns.map((c) => {
      if (typeof c === "string") return key(c)
      const fields = [
        ...(c.column === undefined ? [] : [`column: ${key(c.column)}`]),
        ...(c.expression === undefined ? [] : [`expression: ${sqlTemplate(c.expression, usage)}`]),
        ...(["direction", "nulls", "opclass", "collate"] as const).flatMap((k) =>
          c[k] === undefined ? [] : [`${k}: ${str(c[k])}`],
        ),
        ...(c.prefix === undefined ? [] : [`prefix: ${c.prefix}`]),
      ]
      return `{ ${fields.join(", ")} }`
    })
    lines.push(`${indent}  {`)
    lines.push(`${indent}    name: ${str(i.name)},`)
    lines.push(`${indent}    columns: [${columns.join(", ")}],`)
    if (i.include) lines.push(`${indent}    include: [${i.include.map(key).join(", ")}],`)
    if (i.unique) lines.push(`${indent}    unique: true,`)
    if (i.using) lines.push(`${indent}    using: ${str(i.using)},`)
    if (i.with) lines.push(`${indent}    with: ${str(i.with)},`)
    if (i.where) lines.push(`${indent}    where: ${str(i.where)},`)
    lines.push(`${indent}  },`)
  }
  lines.push(`${indent}],`)
  return lines
}

function renderColumn(
  c: IntrospectedColumn,
  dialect: Dialect,
  inCompositePk: boolean,
  usage: Usage,
  enumConsts: ReadonlyMap<string, string>,
  names: Naming,
  owner: IntrospectedTable,
): { code: string; factory?: string; todo?: string } {
  const table = owner.name
  const ownsKey = (keys: readonly { readonly columns: readonly string[] }[] | undefined): boolean =>
    keys?.some((k) => k.columns.length === 1 && k.columns[0] === c.name) ?? false
  const enumConst = c.enumName === undefined ? undefined : enumConsts.get(c.enumName)
  const knownType = /^[A-Za-z_][A-Za-z0-9_]*$/.test(c.dataType)
  const dataType = knownType ? c.dataType : "text"
  const custom = c.customType === undefined ? undefined : customName(usage, c.customType, dialect)
  if (c.customType !== undefined) {
    usage.warn(
      `column ${str(`${table}.${c.name}`)} has the type ${c.customType}, which no column factory prints; it is a customType`,
    )
  }
  const jsonType = usage.jsonTypes.get(`${table}.${c.name}`)
  const factory = enumConst === undefined && custom === undefined ? dataType : undefined
  const isPrimaryKey = c.isPrimaryKey && !inCompositePk
  const args = (c.typeArgs ?? []).map((arg) => str(arg)).join(", ")
  const options = c.unsigned ? "{ unsigned: true }" : ""
  const parts: string[] = [
    enumConst !== undefined
      ? `${enumConst}.column()`
      : `${custom ?? dataType}${jsonType === undefined ? "" : `<${jsonType.name}>`}(${args === "" ? options : args})`,
  ]
  if (c.identity !== undefined) parts.push(identityCall(c.identity))
  if (c.oneOf !== undefined) parts.push(`.oneOf(${str(c.oneOf)})`)
  if (c.collation !== undefined) parts.push(`.collate(${str(c.collation)})`)
  const needsNotNull = !c.nullable && !isPrimaryKey && c.identity === undefined
  if (c.arrayDims !== undefined) {
    if (needsNotNull) parts.push(".notNull()")
    parts.push(c.arrayDims === 1 ? ".array()" : `.array(${c.arrayDims})`)
  }
  if (isPrimaryKey) parts.push(".primaryKey()")
  if (c.isUnique && !isPrimaryKey && !ownsKey(owner.constraints?.uniques)) {
    const options = [
      ...(c.uniqueNullsNotDistinct ? ["nullsNotDistinct: true"] : []),
      ...(c.uniqueDeferrable ? [`deferrable: ${deferralCode(c.uniqueDeferrable)}`] : []),
    ]
    parts.push(options.length === 0 ? ".unique()" : `.unique({ ${options.join(", ")} })`)
  }
  if (needsNotNull && c.arrayDims === undefined) {
    parts.push(".notNull()")
  }
  let todo: string | undefined =
    knownType || custom !== undefined ? undefined : `TYPE ${c.dataType.replace(/\s+/g, " ")}`
  if (c.generated !== undefined) {
    const stored = c.generated.stored ? "{ stored: true }" : "{ stored: false }"
    parts.push(`.generatedAlwaysAs(${sqlTemplate(c.generated.expression, usage)}, ${stored})`)
  }
  const def = c.generated === undefined ? renderDefault(c, dialect) : { kind: "none" as const }
  if (def.kind === "code") {
    parts.push(def.code)
    if (def.usesSql) usage.sql = true
  } else if (def.kind === "unknown") {
    todo = `DEFAULT ${def.raw.replace(/\s+/g, " ")}`
  }
  if (c.onUpdateNow) parts.push(".onUpdateNow()")
  if (names.snake && snakeOf(keyOf(names, table, c.name)) !== c.name) {
    parts.push(`.name(${str(c.name)})`)
  }
  if (c.comment !== undefined) parts.push(`.comment(${str(c.comment)})`)
  if (c.references && !ownsKey(owner.constraints?.foreignKeys)) {
    const target = keyOf(names, c.references.table, c.references.column)
    parts.push(`.references(${str(c.references.table)}, ${str(target)})`)
    if (isAction(c.references.onDelete)) parts.push(`.onDelete(${str(c.references.onDelete)})`)
    if (isAction(c.references.onUpdate)) parts.push(`.onUpdate(${str(c.references.onUpdate)})`)
    if (c.references.deferrable) {
      parts.push(
        c.references.deferrable.initiallyDeferred
          ? ".deferrable({ initiallyDeferred: true })"
          : ".deferrable()",
      )
    }
  }
  const out: { code: string; factory?: string; todo?: string } = { code: parts.join("") }
  if (factory !== undefined) out.factory = factory
  if (todo !== undefined) out.todo = todo
  return out
}

function identityCall(identity: NonNullable<IntrospectedColumn["identity"]>): string {
  const number = (text: string): string => (Number.isSafeInteger(Number(text)) ? text : `${text}n`)
  const options = [
    identity.startWith === undefined ? undefined : `startWith: ${number(identity.startWith)}`,
    identity.incrementBy === undefined ? undefined : `incrementBy: ${number(identity.incrementBy)}`,
  ].filter((o) => o !== undefined)
  const method =
    identity.kind === "always" ? "generatedAlwaysAsIdentity" : "generatedByDefaultAsIdentity"
  return `.${method}(${options.length === 0 ? "" : `{ ${options.join(", ")} }`})`
}

type DefaultRender =
  | { kind: "none" }
  | { kind: "code"; code: string; usesSql: boolean }
  | { kind: "unknown"; raw: string }

const NUMERIC_TYPES = new Set([
  "integer",
  "bigint",
  "smallint",
  "real",
  "doublePrecision",
  "numeric",
  "decimal",
  "tinyint",
  "mediumint",
  "year",
  "money",
])
const TEXTUAL_TYPES = new Set([
  "text",
  "varchar",
  "char",
  "uuid",
  "date",
  "time",
  "timestamp",
  "timestamptz",
  "interval",
])
const TEMPORAL_TYPES = new Set(["date", "time", "timestamp", "timestamptz"])

const SQL_DEFAULTS: Record<Dialect, RegExp> = {
  pg: /^(?:now\(\)|current_timestamp(?:\(\d\))?|current_date|current_time(?:\(\d\))?|localtimestamp(?:\(\d\))?|gen_random_uuid\(\))$/i,
  mysql: /^(?:now\(\d?\)|current_timestamp(?:\(\d?\))?)$/i,
  sqlite: /^current_(?:timestamp|date|time)$/i,
  mssql:
    /^(?:getdate|getutcdate|sysdatetime|sysutcdatetime|sysdatetimeoffset|newid)\(\)$|^current_timestamp$/i,
}

const QUOTED = /^(?:N)?'((?:[^']|'')*)'$/
const NUMBER = /^-?\d+(?:\.\d+)?$/
const PG_CAST =
  /^('(?:[^']|'')*')::(?:"[^"]+"|[a-z_][a-z0-9_ ]*)(?:\.(?:"[^"]+"|[a-z_][a-z0-9_]*))?(?:\([\d, ]+\))?$/i

function renderDefault(c: IntrospectedColumn, dialect: Dialect): DefaultRender {
  const raw = c.defaultExpression
  if (raw === undefined || raw === null) return { kind: "none" }
  if (/^(?:big|small)?serial$/.test(c.dataType)) return { kind: "none" }
  const asSql = (sqlText: string): DefaultRender => ({
    kind: "code",
    code: `.defaultTo(sql\`${templateText(sqlText)}\`)`,
    usesSql: true,
  })
  const unknown: DefaultRender =
    c.defaultSql === undefined ? { kind: "unknown", raw } : asSql(c.defaultSql)

  if (dialect === "mysql" && c.defaultSql?.startsWith("(")) return unknown

  let text = raw.trim()
  if (dialect === "mssql" || dialect === "sqlite") text = unwrapParens(text)
  if (text === "") return unknown

  if (SQL_DEFAULTS[dialect].test(text)) {
    if (dialect === "mysql" && !TEMPORAL_TYPES.has(c.dataType)) return unknown
    return asSql(text)
  }

  const literal = parseLiteral(text, c, dialect)
  if (literal === undefined) return unknown
  if (literal === null && !c.nullable) return unknown
  // A string literal is printed with N on SQL Server, whose catalog keeps the one it was given.
  if (dialect === "mssql" && c.defaultSql !== undefined && text.startsWith("'")) return unknown
  if (c.customType !== undefined && literal !== null && c.defaultSql !== undefined) {
    if (customData(c.customType, dialect) !== (literal.startsWith('"') ? "string" : "number"))
      return unknown
  }
  return {
    kind: "code",
    code: `.defaultTo(${literal === null ? "null" : literal})`,
    usesSql: false,
  }
}

function parseLiteral(
  text: string,
  c: IntrospectedColumn,
  dialect: Dialect,
): string | null | undefined {
  const type = c.dataType
  if (dialect === "pg") {
    if (/^null(?:::[a-z_][a-z0-9_ ]*(?:\([\d, ]+\))?)?$/i.test(text)) return null
    if (type === "boolean") {
      if (/^true$/i.test(text)) return "true"
      if (/^false$/i.test(text)) return "false"
      return undefined
    }
    if (NUMERIC_TYPES.has(type) && NUMBER.test(text)) return numberCode(text)
    const cast = PG_CAST.exec(text)
    const quoted = cast ? cast[1]! : text
    const m = /^'((?:[^']|'')*)'$/.exec(quoted)
    if (!m) return undefined
    const value = m[1]!.replaceAll("''", "'")
    if (NUMERIC_TYPES.has(type)) return NUMBER.test(value) && cast ? numberCode(value) : undefined
    if (TEXTUAL_TYPES.has(type) || c.enumName !== undefined) return str(value)
    return undefined
  }

  if (/^null$/i.test(text)) return null
  if (type === "boolean") {
    if (text === "1" || /^true$/i.test(text)) return "true"
    if (text === "0" || /^false$/i.test(text)) return "false"
    return undefined
  }
  if (NUMERIC_TYPES.has(type)) return NUMBER.test(text) ? numberCode(text) : undefined
  if (dialect === "mysql") {
    if (text.includes("'")) return undefined
    if (type === "text" || type === "varchar" || type === "char") return str(text)
    if (TEMPORAL_TYPES.has(type) && /^[\d\-: .]+$/.test(text)) return str(text)
    return undefined
  }
  const m = QUOTED.exec(text)
  if (!m) return undefined
  if (!TEXTUAL_TYPES.has(type)) return undefined
  return str(m[1]!.replaceAll("''", "'"))
}

function numberCode(text: string): string | undefined {
  const n = Number(text)
  return Number.isFinite(n) && String(n) === text ? text : undefined
}

function unwrapParens(text: string): string {
  let out = text.trim()
  while (out.startsWith("(") && out.endsWith(")") && closingIndex(out) === out.length - 1) {
    out = out.slice(1, -1).trim()
  }
  return out
}

function closingIndex(text: string): number {
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === "'") {
      i++
      while (i < text.length && !(text[i] === "'" && text[i + 1] !== "'")) {
        i += text[i] === "'" ? 2 : 1
      }
    } else if (ch === "(") {
      depth++
    } else if (ch === ")") {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * Emit the column name as a safe object key. Plain identifiers go
 * unquoted; anything with a hyphen, space, or reserved char gets
 * wrapped in double quotes.
 */
function identifier(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : str(name)
}
