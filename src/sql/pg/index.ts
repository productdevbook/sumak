import { pgDialect } from "../../dialect/pg.ts"
import { splitTableKey } from "../../schema/table-key.ts"
import { quoteIdentifier } from "../../utils/identifier.ts"
import { EngineSetupError } from "../engine.ts"
import type {
  DeclaredType,
  EngineOptions,
  EngineReport,
  ReportedColumn,
  ReportedType,
  SqlDialectModule,
  SqlEngine,
} from "../engine.ts"
import { renderSql, tokenAt } from "../parse.ts"
import type { ParsedFile, RenderedSql } from "../parse.ts"
import { SqlFileProblem } from "../problem.ts"
import { columnKeyOf } from "../schema-info.ts"
import type { SchemaInfo } from "../schema-info.ts"
import { outputsOf, sourceOfOutput, textOf } from "./columns.ts"
import type { Relation, Relations } from "./columns.ts"
import { parseNodeTree, queryOf } from "./node-tree.ts"
import { NullProof } from "./nullability.ts"
import { CAST, reportedType } from "./types.ts"
import type { PgType } from "./types.ts"

/** What this module uses of `@electric-sql/pglite`. */
interface Pglite {
  exec(sql: string): Promise<unknown>
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>
  close(): Promise<void>
}

/** The layout of the analysed query tree belongs to a major version; the tests run these. */
const TESTED_MAJORS: readonly number[] = [19]

const STATEMENT = "sumak_statement"
const PREPARE = `PREPARE ${STATEMENT} AS `
const INDETERMINATE = "42P18"

/** What the function depends on, and what the views in it depend on. */
const TOUCHED = `WITH RECURSIVE touched(classid, objid) AS (
  SELECT d.refclassid, d.refobjid FROM pg_depend d
  WHERE d.classid = 'pg_proc'::regclass AND d.objid = $1::oid
  UNION
  SELECT d.refclassid, d.refobjid
  FROM touched t
  JOIN pg_rewrite r ON t.classid = 'pg_class'::regclass AND r.ev_class = t.objid AND r.ev_type = '1'
  JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid
)`

const RELATIONS = `${TOUCHED}
SELECT DISTINCT c.oid::text AS oid, n.nspname::text AS namespace, c.relname::text AS name, c.relkind::text AS kind,
  (SELECT r.ev_action::text FROM pg_rewrite r WHERE r.ev_class = c.oid AND r.ev_type = '1') AS rule
FROM touched t
JOIN pg_class c ON t.classid = 'pg_class'::regclass AND c.oid = t.objid
JOIN pg_namespace n ON n.oid = c.relnamespace
ORDER BY 2, 3`

const USER_FUNCTIONS = `${TOUCHED}
SELECT p.proname::text AS name
FROM touched t
JOIN pg_proc p ON t.classid = 'pg_proc'::regclass AND p.oid = t.objid
WHERE p.pronamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
LIMIT 1`

/** Functions that run SQL text they are given: PostgreSQL records nothing of what that reads. */
const RUNS_SQL_TEXT = `SELECT p.proname::text AS name FROM pg_proc p
WHERE p.oid = ANY(string_to_array($1, ',')::oid[])
  AND p.pronamespace = 'pg_catalog'::regnamespace
  AND p.proname::text ~ '^((query|table|cursor|schema|database)_to_xml|(ts_stat|ts_rewrite)$)'
LIMIT 1`

const COLUMNS = `SELECT a.attrelid::text AS relation, a.attnum::text AS number, a.attname::text AS name, a.attnotnull AS "notNull"
FROM pg_attribute a WHERE a.attrelid = ANY(string_to_array($1, ',')::oid[]) AND a.attnum > 0`

const TYPES = `SELECT t.oid::text AS oid, t.typname::text AS name, t.typtype::text AS kind, t.typcategory::text AS category,
  t.typelem::text AS element, t.typbasetype::text AS base,
  (SELECT json_agg(e.enumlabel ORDER BY e.enumsortorder)::text FROM pg_enum e WHERE e.enumtypid = t.oid) AS labels
FROM pg_type t WHERE t.oid = ANY(string_to_array($1, ',')::oid[])`

/** Relations with rows to read: tables, partitioned and foreign tables, views, materialized views. */
const READABLE: ReadonlySet<string> = new Set(["r", "p", "f", "v", "m"])
/** What a statement may depend on without reading rows from it: sequences, indexes, row types. */
const HARMLESS: ReadonlySet<string> = new Set(["S", "i", "I", "c", "t"])

interface TouchedRow {
  readonly oid: string
  readonly namespace: string
  readonly name: string
  readonly kind: string
  readonly rule: string | null
}

interface Analysis {
  readonly tree: string
  readonly touched: readonly TouchedRow[]
  readonly relations: Relations
  readonly opaque: boolean
}

function split(list: string | null): string[] {
  return list === null || list === "" ? [] : list.split(",")
}

/** PostgreSQL counts characters, JavaScript UTF-16 units. */
function unitOffset(text: string, characters: number): number {
  let units = 0
  for (const char of text) {
    if (characters-- <= 0) break
    units += char.length
  }
  return units
}

function errorField(error: unknown, field: "code" | "position"): string | undefined {
  const value = (error as { readonly [key: string]: unknown } | null)?.[field]
  return value === undefined || value === null ? undefined : String(value)
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** The error of a statement sent after `prefix`, at its place in the file. */
function problemOf(
  error: unknown,
  prefix: string,
  rendered: RenderedSql,
  file: ParsedFile,
): SqlFileProblem {
  const message = messageOf(error)
  const undeclared = errorField(error, "code") === INDETERMINATE && /\$(\d+)/.exec(message)
  const param = undeclared ? file.params[Number(undeclared[1]) - 1] : undefined
  if (param !== undefined) {
    return new SqlFileProblem(
      `PostgreSQL cannot tell the type of :${param.name}; declare it: -- @param ${param.name} type`,
      param.occurrences[0]!,
    )
  }
  const position = errorField(error, "position")
  if (position === undefined) return new SqlFileProblem(message, file.tokens[0]!)
  const at = unitOffset(prefix + rendered.sql, Number(position) - 1) - prefix.length
  return new SqlFileProblem(message, tokenAt(file, rendered.original(Math.max(0, at))))
}

class PgEngine implements SqlEngine {
  readonly version: string
  readonly #pg: Pglite
  readonly #schema: SchemaInfo
  readonly #types = new Map<string, PgType>()

  constructor(pg: Pglite, version: string, schema: SchemaInfo) {
    this.#pg = pg
    this.version = version
    this.#schema = schema
  }

  close(): Promise<void> {
    return this.#pg.close()
  }

  async describe(
    file: ParsedFile,
    declared: ReadonlyMap<string, DeclaredType>,
  ): Promise<EngineReport> {
    const { rendered, params, results } = await this.#prepare(file, declared)
    const analysis = await this.#analyse(file, rendered, params)
    const query = queryOf(parseNodeTree(analysis.tree))
    if (query === undefined) {
      throw new SqlFileProblem("PostgreSQL kept no query for this statement", file.tokens[0]!)
    }
    await this.#loadTypes([...params, ...results])
    const proof = new NullProof(analysis.relations)
    const keys = new Map(analysis.touched.map((row) => [row.oid, this.#keyOf(row)]))
    const columns = outputsOf(query).map((entry, i): ReportedColumn => {
      const name = textOf(entry, "resname")
      const source = sourceOfOutput(query, entry, analysis.relations)
      const table = source && keys.get(source.relation)
      const column =
        source && table !== undefined ? columnKeyOf(this.#schema, table, source.name) : undefined
      return {
        name: name === "?column?" ? undefined : name,
        type: this.#typeOf(results[i]),
        source: table === undefined || column === undefined ? undefined : { table, column },
        notNull: proof.output({ query }, textOf(entry, "resno") ?? ""),
      }
    })
    return {
      sql: rendered.sql,
      bind: file.params.map((_, i) => i),
      params: params.map((oid) => this.#typeOf(oid)),
      columns,
      tables: [
        ...new Set(
          analysis.touched.filter((r) => READABLE.has(r.kind)).map((r) => keys.get(r.oid)!),
        ),
      ],
      opaque: analysis.opaque,
    }
  }

  async typeOfColumn(table: string, column: string): Promise<ReportedType> {
    const oid = (await this.#columnType(table, column)).oid
    await this.#loadTypes([oid])
    return this.#typeOf(oid)
  }

  #keyOf({ namespace, name }: Pick<TouchedRow, "namespace" | "name">): string {
    const qualified = `${namespace}.${name}`
    if (Object.hasOwn(this.#schema.tables, qualified)) return qualified
    return namespace === "public" ? name : qualified
  }

  async #columnType(table: string, column: string): Promise<{ oid: string; name: string }> {
    const { schema, name } = splitTableKey(table)
    const relation = [schema, name]
      .filter((part) => part !== undefined)
      .map((part) => quoteIdentifier(part, "pg"))
      .join(".")
    // Without the -1 a char(n) column is named "character", and a cast to that keeps one letter.
    const { rows } = await this.#pg.query<{ oid: string; name: string }>(
      `SELECT a.atttypid::text AS oid, format_type(a.atttypid, -1) AS name
       FROM pg_attribute a WHERE a.attrelid = to_regclass($1) AND a.attname = $2`,
      [relation, this.#schema.tables[table]![column]!],
    )
    return rows[0]!
  }

  /**
   * Prepares the statement as it will be sent. PostgreSQL infers the parameter types; where it
   * cannot, the declared ones are written as casts, because no driver sends types with the values.
   */
  async #prepare(
    file: ParsedFile,
    declared: ReadonlyMap<string, DeclaredType>,
  ): Promise<{ rendered: RenderedSql; params: string[]; results: string[] }> {
    const bare = renderSql(file, (param) => `$${param + 1}`)
    try {
      return { rendered: bare, ...(await this.#preparedTypes(bare)) }
    } catch (error) {
      const problem = problemOf(error, PREPARE, bare, file)
      if (declared.size === 0) throw problem
      const casts = await this.#casts(declared)
      const cast = renderSql(file, (param, subscripted) => {
        const type = casts.get(file.params[param]!.name)
        if (type === undefined) return `$${param + 1}`
        const written = `$${param + 1}::${type}`
        return subscripted ? `(${written})` : written
      })
      try {
        return { rendered: cast, ...(await this.#preparedTypes(cast)) }
      } catch (second) {
        // An undetermined type is the last thing PostgreSQL checks, so then the casts are at fault.
        if (errorField(error, "code") !== INDETERMINATE) throw problem
        throw problemOf(second, PREPARE, cast, file)
      }
    }
  }

  async #casts(declared: ReadonlyMap<string, DeclaredType>): Promise<Map<string, string>> {
    const casts = new Map<string, string>()
    for (const [name, type] of declared) {
      casts.set(
        name,
        "table" in type
          ? (await this.#columnType(type.table, type.column)).name
          : CAST[type.type] + (type.array ? "[]" : ""),
      )
    }
    return casts
  }

  async #preparedTypes({ sql }: RenderedSql): Promise<{ params: string[]; results: string[] }> {
    await this.#pg.exec(PREPARE + sql)
    try {
      const { rows } = await this.#pg.query<{ params: string | null; results: string | null }>(
        `SELECT array_to_string(parameter_types::oid[], ',') AS params, array_to_string(result_types::oid[], ',') AS results
         FROM pg_prepared_statements WHERE name = $1`,
        [STATEMENT],
      )
      return { params: split(rows[0]!.params), results: split(rows[0]!.results) }
    } finally {
      await this.#pg.exec(`DEALLOCATE ${STATEMENT}`)
    }
  }

  /** Has PostgreSQL parse the statement as the body of a function, and reads what it kept. */
  async #analyse(
    file: ParsedFile,
    rendered: RenderedSql,
    params: readonly string[],
  ): Promise<Analysis> {
    const types = await this.#typeNames(params)
    const prefix = `CREATE FUNCTION ${STATEMENT}(${types.join(", ")}) RETURNS void LANGUAGE sql BEGIN ATOMIC `
    await this.#pg.exec("BEGIN")
    try {
      try {
        await this.#pg.exec(`${prefix}${rendered.sql}; END`)
      } catch (error) {
        throw problemOf(error, prefix, rendered, file)
      }
      const { rows } = await this.#pg.query<{ oid: string; tree: string }>(
        `SELECT p.oid::text AS oid, p.prosqlbody::text AS tree FROM pg_proc p
         WHERE p.proname = $1 ORDER BY p.oid DESC LIMIT 1`,
        [STATEMENT],
      )
      const { oid, tree } = rows[0]!
      const touched = (await this.#pg.query<TouchedRow>(RELATIONS, [oid])).rows
      return {
        tree,
        touched,
        relations: await this.#relations(touched),
        opaque: await this.#opaque(oid, tree, touched),
      }
    } finally {
      await this.#pg.exec("ROLLBACK")
    }
  }

  async #typeNames(oids: readonly string[]): Promise<string[]> {
    if (oids.length === 0) return []
    const { rows } = await this.#pg.query<{ name: string }>(
      `SELECT format_type(t.oid, NULL) AS name
       FROM unnest(string_to_array($1, ',')::oid[]) WITH ORDINALITY AS t(oid, ord) ORDER BY t.ord`,
      [oids.join(",")],
    )
    return rows.map((row) => row.name)
  }

  async #relations(touched: readonly TouchedRow[]): Promise<Relations> {
    const relations = new Map<
      string,
      Relation & { columns: Map<string, { name: string; notNull: boolean }> }
    >()
    for (const { oid, rule } of touched) {
      relations.set(oid, {
        columns: new Map(),
        query: rule === null ? undefined : queryOf(parseNodeTree(rule)),
      })
    }
    if (relations.size === 0) return relations
    const { rows } = await this.#pg.query<{
      relation: string
      number: string
      name: string
      notNull: boolean
    }>(COLUMNS, [[...relations.keys()].join(",")])
    for (const { relation, number, name, notNull } of rows) {
      relations.get(relation)!.columns.set(number, { name, notNull })
    }
    return relations
  }

  async #opaque(oid: string, tree: string, touched: readonly TouchedRow[]): Promise<boolean> {
    if (touched.some(({ kind }) => !READABLE.has(kind) && !HARMLESS.has(kind))) return true
    if ((await this.#pg.query(USER_FUNCTIONS, [oid])).rows.length > 0) return true
    const called = new Set(
      [tree, ...touched.map((row) => row.rule ?? "")].flatMap((text) =>
        [...text.matchAll(/:funcid (\d+)/g)].map((match) => match[1]!),
      ),
    )
    if (called.size === 0) return false
    return (await this.#pg.query(RUNS_SQL_TEXT, [[...called].join(",")])).rows.length > 0
  }

  async #loadTypes(oids: readonly string[]): Promise<void> {
    let missing = [...new Set(oids)].filter((oid) => !this.#types.has(oid))
    while (missing.length > 0) {
      const { rows } = await this.#pg.query<PgType>(TYPES, [missing.join(",")])
      for (const row of rows) this.#types.set(row.oid, row)
      missing = [...new Set(rows.flatMap((row) => [row.element, row.base]))].filter(
        (oid) => oid !== "0" && !this.#types.has(oid),
      )
    }
  }

  #typeOf(oid: string | undefined): ReportedType {
    return reportedType(oid ?? "0", this.#types)
  }
}

async function openPg({ schema, load }: EngineOptions): Promise<SqlEngine> {
  let PGlite: new () => Pglite
  try {
    ;({ PGlite } = (await load("@electric-sql/pglite")) as { PGlite: new () => Pglite })
  } catch (error) {
    throw new EngineSetupError(
      "dialect",
      `SQL files for PostgreSQL are checked with @electric-sql/pglite: add it to devDependencies (${messageOf(error)})`,
    )
  }
  const pg = new PGlite()
  try {
    const { rows } = await pg.query<{ number: string }>(
      "SELECT current_setting('server_version_num') AS number",
    )
    const { number } = rows[0]!
    const major = Math.floor(Number(number) / 10_000)
    if (!TESTED_MAJORS.includes(major)) {
      throw new EngineSetupError(
        "dialect",
        `this version of sumak reads the queries of PostgreSQL ${TESTED_MAJORS.join(", ")}, and the installed @electric-sql/pglite is PostgreSQL ${major}`,
      )
    }
    for (const statement of schema.ddl) {
      try {
        await pg.exec(statement)
      } catch (error) {
        throw new EngineSetupError(
          "schema",
          `PostgreSQL refuses the schema: ${messageOf(error)} in ${statement}`,
        )
      }
    }
    return new PgEngine(pg, `PostgreSQL ${number}`, schema)
  } catch (error) {
    await pg.close()
    throw error
  }
}

export const pgSqlFiles: SqlDialectModule = {
  name: "pg",
  lex: {
    identifierQuotes: ['"'],
    stringQuotes: ["'"],
    backslash: "e-strings",
    dollarQuotes: true,
    hashComments: false,
    nestedComments: true,
    arraySlices: true,
    placeholder: /\$\d+/y,
  },
  fold: (name) => name.replaceAll(/[A-Z]+/g, (letters) => letters.toLowerCase()),
  dialect: () => pgDialect(),
  open: openPg,
}
