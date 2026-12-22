import type {
  DeclaredType,
  EngineReport,
  ReportedType,
  SqlDialectModule,
  SqlEngine,
} from "./engine.ts"
import { nameOfToken, nameSpanOf, outlineOf, placeColumns } from "./outline.ts"
import type { ColumnPlace } from "./outline.ts"
import { parseSqlFile } from "./parse.ts"
import type { Declaration, FileParam, ParsedFile } from "./parse.ts"
import { SqlFileProblem } from "./problem.ts"
import type { Span } from "./problem.ts"
import { columnKeyOf } from "./schema-info.ts"
import type { SchemaInfo } from "./schema-info.ts"
import type { SqlFileCodec, SqlFileSource, SqlFileType, SqlTypeName } from "./source.ts"

export interface DescribedType {
  readonly type: SqlFileType
  readonly labels?: readonly string[]
}

export interface DescribedParam extends DescribedType, FileParam {
  readonly nullable: boolean
}

export interface DescribedColumn extends DescribedType {
  readonly name: string
  readonly nullable: boolean
  readonly required: boolean
  readonly place: ColumnPlace
  /** The other places of the file that name this column by its alias. */
  readonly references: readonly Span[]
}

/** A SQL file with the type of everything in it. */
export interface DescribedFile {
  readonly file: ParsedFile
  readonly dialect: SqlDialectModule["name"]
  readonly params: readonly DescribedParam[]
  readonly columns: readonly DescribedColumn[]
  readonly report: EngineReport
}

const NUMERIC: ReadonlySet<SqlTypeName> = new Set(["number", "bigint", "numeric"])

function fits(declared: SqlTypeName, reported: SqlTypeName): boolean {
  return (
    declared === reported ||
    (NUMERIC.has(declared) && NUMERIC.has(reported)) ||
    (declared === "string" && reported === "uuid")
  )
}

function codecFor(declared: SqlTypeName, reported: SqlTypeName | undefined): SqlFileCodec {
  if (declared !== "number" || (reported !== "bigint" && reported !== "numeric")) return declared
  return `${reported}:number`
}

function declaredType({ type, typeSpan }: Declaration, schema: SchemaInfo): DeclaredType {
  if (!("path" in type)) return type
  const dot = type.path.lastIndexOf(".")
  const table = type.path.slice(0, dot)
  const written = type.path.slice(dot + 1)
  const columns = Object.hasOwn(schema.tables, table) ? schema.tables[table]! : undefined
  if (columns === undefined) {
    throw new SqlFileProblem(`the schema has no table ${table}`, typeSpan)
  }
  const column = Object.hasOwn(columns, written) ? written : columnKeyOf(schema, table, written)
  if (column === undefined) {
    throw new SqlFileProblem(`the table ${table} has no column ${written}`, typeSpan)
  }
  return { table, column }
}

interface Resolver {
  readonly engine: SqlEngine
  readonly declared: ReadonlyMap<string, DeclaredType>
}

/** What a header line and the database's report make of a value together. */
async function settle(
  resolver: Resolver,
  declaration: Declaration,
  reported: ReportedType,
): Promise<DescribedType> {
  const declared = resolver.declared.get(declaration.name)!
  const own =
    "table" in declared
      ? await resolver.engine.typeOfColumn(declared.table, declared.column)
      : declared
  const agrees =
    reported.type === undefined ||
    own.type === undefined ||
    (own.array === reported.array &&
      (fits(own.type, reported.type) || reported.also?.includes(own.type) === true))
  if (!agrees) {
    throw new SqlFileProblem(
      `${declaration.name} is declared ${own.type}${own.array ? "[]" : ""}, but the database reports ${reported.name}`,
      declaration.typeSpan,
    )
  }
  if ("table" in declared) return { type: { table: declared.table, column: declared.column } }
  return { type: { codec: codecFor(declared.type, reported.type), array: declared.array } }
}

function byDefault(reported: ReportedType): DescribedType | undefined {
  if (reported.type === undefined) return undefined
  return {
    type: { codec: reported.type, array: reported.array },
    ...(reported.labels === undefined ? {} : { labels: reported.labels }),
  }
}

/** What a message calls a type; an engine that reports none has no name for it either. */
const typeNote = ({ name }: ReportedType): string =>
  name === ""
    ? "has no type the database reports"
    : `has the type ${name}, which sumak does not know`

function refuseArrays(lines: ReadonlyMap<string, Declaration>): void {
  for (const { type, typeSpan } of lines.values()) {
    if (!("path" in type) && type.array) {
      throw new SqlFileProblem("only PostgreSQL has arrays", typeSpan)
    }
  }
}

/** Parses a SQL file, has the database describe it and settles every type. */
export async function describeSqlFile(
  text: string,
  dialect: SqlDialectModule,
  engine: SqlEngine,
  schema: SchemaInfo,
): Promise<DescribedFile> {
  const file = parseSqlFile(text, dialect.lex)
  if (dialect.name !== "pg") {
    refuseArrays(file.declaredParams)
    refuseArrays(file.declaredColumns)
  }
  const declare = (lines: ReadonlyMap<string, Declaration>): Map<string, DeclaredType> =>
    new Map([...lines].map(([name, line]) => [name, declaredType(line, schema)]))
  const declaredParams = declare(file.declaredParams)
  const declaredColumns = declare(file.declaredColumns)
  const report = await engine.describe(file, declaredParams)

  const params: DescribedParam[] = []
  for (const [i, param] of file.params.entries()) {
    const reported = report.params[i]!
    const line = file.declaredParams.get(param.name)
    const type =
      line === undefined
        ? byDefault(reported)
        : await settle({ engine, declared: declaredParams }, line, reported)
    if (type === undefined) {
      throw new SqlFileProblem(
        `:${param.name} ${typeNote(reported)}; declare it: -- @param ${param.name} type`,
        param.occurrences[0]!,
      )
    }
    params.push({ ...param, ...type, nullable: line?.nullable === true })
  }

  const outline = outlineOf(file, dialect.returning)
  const places = placeColumns(
    outline,
    report.columns.map((column) => column.name ?? ""),
    file,
    dialect.fold,
  )
  const named = new Set<string>()
  const inputNames = new Set(
    report.tables.flatMap((table) =>
      Object.hasOwn(schema.tables, table) ? Object.values(schema.tables[table]!) : [],
    ),
  )
  const columns: DescribedColumn[] = []
  for (const [i, column] of report.columns.entries()) {
    const place = places[i]!
    const { name } = column
    if (name === undefined) {
      throw new SqlFileProblem("this result column has no name; write AS name after it", place.span)
    }
    if (named.has(name)) {
      throw new SqlFileProblem(
        `two result columns are named ${name}; give one another name with AS`,
        place.span,
      )
    }
    named.add(name)
    const line = file.declaredColumns.get(name)
    let type: DescribedType | undefined
    if (line !== undefined) {
      type = await settle({ engine, declared: declaredColumns }, line, column.type)
    } else if (column.source !== undefined) type = { type: column.source }
    else type = byDefault(column.type)
    if (type === undefined) {
      throw new SqlFileProblem(
        `the result column ${name} ${typeNote(column.type)}; declare it: -- @column ${name} type`,
        place.span,
      )
    }
    const marker = file.markers.get(name)
    // GROUP BY reads a name as an input column first, ORDER BY as an output column first.
    const keys = [...outline.orderBy, ...(inputNames.has(name) ? [] : outline.groupBy)]
    columns.push({
      name,
      ...type,
      nullable: marker?.nullable ?? (line?.nullable === true || !column.notNull),
      required: marker?.nullable === false,
      place,
      references: place.alias
        ? keys
            .filter((token) => nameOfToken(token, file, dialect.fold) === name)
            .map((token) => nameSpanOf(token, file))
            .filter((span) => text.slice(span.start, span.end) === name)
        : [],
    })
  }
  for (const line of file.declaredColumns.values()) {
    if (!named.has(line.name)) {
      throw new SqlFileProblem(
        `@column ${line.name}: no result column has this name`,
        line.nameSpan,
      )
    }
  }
  for (const [name, marker] of file.markers) {
    if (!named.has(name)) {
      throw new SqlFileProblem(`${name} is marked, but no result column has this name`, marker.span)
    }
  }
  return { file, dialect: dialect.name, params, columns, report }
}

/** What running the file needs, as data. */
export function sourceOf(described: DescribedFile, path: string): SqlFileSource {
  const { report, file } = described
  return {
    file: path,
    dialect: described.dialect,
    sql: report.sql,
    bind: report.bind,
    params: described.params.map(({ name, type, nullable }) => ({ name, type, nullable })),
    columns: described.columns.map(({ name, type, required }) =>
      required ? { name, type, required } : { name, type },
    ),
    tables: report.tables,
    opaque: report.opaque,
    ...(file.unscoped === undefined ? {} : { unscoped: file.unscoped }),
  }
}
