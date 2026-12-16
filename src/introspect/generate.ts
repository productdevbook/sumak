import type { IntrospectedColumn, IntrospectedSchema, IntrospectedTable } from "./types.ts"

type Dialect = IntrospectedSchema["dialect"]

/**
 * Options for {@link generateSchemaCode}.
 */
export interface GenerateOptions {
  /** Name of the exported const. Defaults to `tables`. */
  readonly varName?: string
  /** Preface every line with this many spaces. Defaults to 0. */
  readonly indent?: number
  /** Emit `import { … } from "sumak/schema"` at the top. Default: true. */
  readonly includeImport?: boolean
}

/**
 * Emit TypeScript source code for a sumak `tables` object equivalent
 * to the introspected schema. The output is meant to be written to a
 * file and committed — it's the schema-as-code mirror of what's
 * currently in the database.
 *
 * Supported in the output:
 *  - Column factory per known data type (`serial()`, `text()`, …).
 *  - Modifiers: `.primaryKey()`, `.notNull()`, `.nullable()`, `.unique()`,
 *    `.references(table, column)`.
 *  - DEFAULT: number, string (PG `'x'::text` casts included), boolean and
 *    NULL literals become `.defaultTo(<literal>)`. The now() /
 *    CURRENT_TIMESTAMP / gen_random_uuid() family of each dialect becomes
 *    `.defaultTo(sql\`…\`)` and adds `import { sql } from "sumak"`.
 *    serial / bigserial defaults are implied by the factory.
 *  - Composite primary keys and CHECK constraints: the table is emitted as
 *    `defineTable(name, columns, { constraints })` with `primaryKey` and
 *    `checks` (raw SQL expressions as the catalog reports them).
 *
 * Not supported:
 *  - A DEFAULT that is not one of the forms above is left out and a
 *    `// TODO: DEFAULT <expr>` comment follows the column.
 *  - Composite UNIQUE and composite foreign keys are not emitted.
 */
export function generateSchemaCode(schema: IntrospectedSchema, opts: GenerateOptions = {}): string {
  const varName = opts.varName ?? "tables"
  const indent = " ".repeat(opts.indent ?? 0)
  const includeImport = opts.includeImport ?? true

  const usedFactories = new Set<string>()
  const usage = { sql: false }
  const tableBlocks: string[] = []

  for (const t of schema.tables) {
    const lines: string[] = []
    const compositePk =
      t.constraints?.primaryKey && t.constraints.primaryKey.columns.length > 1
        ? t.constraints.primaryKey
        : undefined
    const checks = t.constraints?.checks ?? []
    const wrapped = compositePk !== undefined || checks.length > 0
    if (wrapped) {
      usedFactories.add("defineTable")
      lines.push(`${indent}  ${identifier(t.name)}: defineTable(${JSON.stringify(t.name)}, {`)
    } else {
      lines.push(`${indent}  ${identifier(t.name)}: {`)
    }
    for (const c of t.columns) {
      const inCompositePk = compositePk?.columns.includes(c.name) ?? false
      const { code, factory, todo } = renderColumn(c, schema.dialect, inCompositePk, usage)
      usedFactories.add(factory)
      lines.push(`${indent}    ${identifier(c.name)}: ${code},${todo ? ` // TODO: ${todo}` : ""}`)
    }
    if (wrapped) {
      lines.push(...renderTableOptions(t, compositePk, indent))
      lines.push(`${indent}  }),`)
    } else {
      lines.push(`${indent}  },`)
    }
    tableBlocks.push(lines.join("\n"))
  }

  const factories = [...usedFactories].sort()
  const importLine = includeImport
    ? `import { ${factories.join(", ")} } from "sumak/schema"\n` +
      (usage.sql ? `import { sql } from "sumak"\n` : "") +
      "\n"
    : ""

  return (
    `${importLine}${indent}export const ${varName} = {\n` +
    `${tableBlocks.join("\n")}\n` +
    `${indent}} as const\n`
  )
}

function renderTableOptions(
  t: IntrospectedTable,
  compositePk: { readonly name?: string; readonly columns: readonly string[] } | undefined,
  indent: string,
): string[] {
  const lines = [`${indent}  }, {`, `${indent}    constraints: {`]
  if (compositePk) {
    const cols = `[${compositePk.columns.map((c) => JSON.stringify(c)).join(", ")}]`
    lines.push(
      compositePk.name
        ? `${indent}      primaryKey: { name: ${JSON.stringify(compositePk.name)}, columns: ${cols} },`
        : `${indent}      primaryKey: ${cols},`,
    )
  }
  const checks = t.constraints?.checks ?? []
  if (checks.length > 0) {
    lines.push(`${indent}      checks: [`)
    for (const ck of checks) {
      const name = ck.name ? `name: ${JSON.stringify(ck.name)}, ` : ""
      lines.push(`${indent}        { ${name}expression: ${JSON.stringify(ck.expression)} },`)
    }
    lines.push(`${indent}      ],`)
  }
  lines.push(`${indent}    },`, `${indent}  }`)
  return lines
}

function renderColumn(
  c: IntrospectedColumn,
  dialect: Dialect,
  inCompositePk: boolean,
  usage: { sql: boolean },
): { code: string; factory: string; todo?: string } {
  const factory = c.dataType
  const isPrimaryKey = c.isPrimaryKey && !inCompositePk
  const parts: string[] = [`${factory}()`]
  if (isPrimaryKey) parts.push(".primaryKey()")
  if (c.isUnique && !isPrimaryKey) parts.push(".unique()")
  if (c.nullable) {
    parts.push(".nullable()")
  } else if (!isPrimaryKey) {
    parts.push(".notNull()")
  }
  let todo: string | undefined
  const def = renderDefault(c, dialect)
  if (def.kind === "code") {
    parts.push(def.code)
    if (def.usesSql) usage.sql = true
  } else if (def.kind === "unknown") {
    todo = `DEFAULT ${def.raw.replace(/\s+/g, " ")}`
  }
  if (c.references) {
    parts.push(`.references("${c.references.table}", "${c.references.column}")`)
    if (c.references.onDelete && c.references.onDelete !== "NO ACTION") {
      parts.push(`.onDelete("${c.references.onDelete}")`)
    }
  }
  return todo === undefined
    ? { code: parts.join(""), factory }
    : { code: parts.join(""), factory, todo }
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
const PG_CAST = /^('(?:[^']|'')*')::[a-z_][a-z0-9_ ]*(?:\([\d, ]+\))?$/i

function renderDefault(c: IntrospectedColumn, dialect: Dialect): DefaultRender {
  const raw = c.defaultExpression
  if (raw === undefined || raw === null) return { kind: "none" }
  if (c.dataType === "serial" || c.dataType === "bigserial") return { kind: "none" }
  const unknown: DefaultRender = { kind: "unknown", raw }

  let text = raw.trim()
  if (dialect === "mssql" || dialect === "sqlite") text = unwrapParens(text)
  if (text === "") return unknown

  if (SQL_DEFAULTS[dialect].test(text)) {
    if (dialect === "mysql" && !TEMPORAL_TYPES.has(c.dataType)) return unknown
    return { kind: "code", code: `.defaultTo(sql\`${text}\`)`, usesSql: true }
  }

  const literal = parseLiteral(text, c, dialect)
  if (literal === undefined) return unknown
  if (literal === null && !c.nullable) return unknown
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
    if (TEXTUAL_TYPES.has(type)) return JSON.stringify(value)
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
    if (type === "text" || type === "varchar" || type === "char") return JSON.stringify(text)
    if (TEMPORAL_TYPES.has(type) && /^[\d\-: .]+$/.test(text)) return JSON.stringify(text)
    return undefined
  }
  const m = QUOTED.exec(text)
  if (!m) return undefined
  if (!TEXTUAL_TYPES.has(type)) return undefined
  return JSON.stringify(m[1]!.replaceAll("''", "'"))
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
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : JSON.stringify(name)
}
