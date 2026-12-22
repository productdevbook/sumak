import type { DescribedColumn, DescribedFile, DescribedType } from "./describe.ts"
import type { SqlFileProblem, Span } from "./problem.ts"
import type { SqlFileCodec } from "./source.ts"

/** `typescript/enums/spanMapKind`: the same text on both sides, or one place for another. */
const VERBATIM = 0
const ATOM = 1

/** Start and length in the virtual text, start and length in the file, kind. */
export type SpanMapping = readonly [number, number, number, number, number]

export interface VirtualModule {
  readonly text: string
  readonly mappings: readonly SpanMapping[]
}

/** How the virtual module names the schema: the import path and the export. */
export interface SchemaImport {
  readonly path: string
  readonly name: string
}

class Writer {
  text = ""
  readonly mappings: SpanMapping[] = []
  readonly #source: string

  constructor(source: string) {
    this.#source = source
  }

  add(text: string): void {
    this.text += text
  }

  /** `name` where the file has the same letters, so a rename writes through. */
  same(name: string, start: number): void {
    this.mappings.push([this.text.length, name.length, start, name.length, VERBATIM])
    this.text += name
  }

  atom(name: string, { start, end }: Span): void {
    const from = Math.min(start, this.#source.length)
    const length = Math.min(end, this.#source.length) - from
    if (length > 0) this.mappings.push([this.text.length, name.length, from, length, ATOM])
    this.text += name
  }
}

const READ: Readonly<Record<SqlFileCodec, string>> = {
  boolean: "boolean",
  number: "number",
  bigint: "bigint",
  numeric: "string",
  string: "string",
  date: "string",
  timestamp: "Date",
  bytes: "Uint8Array",
  json: "unknown",
  uuid: "string",
  "bigint:number": "number",
  "numeric:number": "number",
}

const WRITE: Readonly<Record<SqlFileCodec, string>> = {
  ...READ,
  bigint: "bigint | number",
  numeric: "string | number",
  date: "string | Date",
  timestamp: "Date | string",
}

function typeText(described: DescribedType, side: "read" | "write"): string {
  const { type, labels } = described
  if ("table" in type) {
    const helper = side === "read" ? "SqlColumnValue" : "SqlParamValue"
    return `${helper}<Schema, ${JSON.stringify(type.table)}, ${JSON.stringify(type.column)}>`
  }
  const value =
    labels === undefined || labels.length === 0
      ? (side === "read" ? READ : WRITE)[type.codec]
      : labels.map((label) => JSON.stringify(label)).join(" | ")
  if (type.array !== true) return value
  return side === "read" ? `(${value} | null)[]` : `readonly (${value})[]`
}

const orNull = (text: string, nullable: boolean): string => (nullable ? `${text} | null` : text)

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/

function writeColumnName(out: Writer, column: DescribedColumn): void {
  const { name, place } = column
  const quoted = JSON.stringify(name)
  const bare = IDENTIFIER.test(name)
  if (!place.alias || (!bare && quoted !== `"${name}"`)) {
    out.atom(bare ? name : quoted, place.span)
  } else if (bare) out.same(name, place.span.start)
  else {
    out.add('"')
    out.same(name, place.span.start)
    out.add('"')
  }
}

function writeColumnReferences(out: Writer, columns: readonly DescribedColumn[]): void {
  const referenced = columns.filter((column) => column.references.length > 0)
  if (referenced.length === 0) return
  out.add("declare const row: Row\n")
  for (const { name, references } of referenced) {
    const bare = IDENTIFIER.test(name)
    if (!bare && JSON.stringify(name) !== `"${name}"`) continue
    for (const { start } of references) {
      out.add(bare ? "row." : 'row["')
      out.same(name, start)
      out.add(bare ? "\n" : '"]\n')
    }
  }
}

function writeModule(out: Writer, described: DescribedFile, schema: SchemaImport): void {
  const { params, columns, dialect } = described
  const uses = (kind: readonly DescribedType[]): boolean => kind.some(({ type }) => "table" in type)
  const names = [
    ...(uses(columns) ? ["SqlColumnValue"] : []),
    "SqlFile",
    ...(uses(params) ? ["SqlParamValue"] : []),
  ]
  out.add(`import type { ${names.join(", ")} } from "sumak/sql"\n`)
  if (uses(columns) || uses(params)) {
    out.add(`type Schema = typeof import(${JSON.stringify(schema.path)}).${schema.name}\n`)
  }
  out.add("export interface Params {\n")
  for (const param of params) {
    out.add("  ")
    out.same(param.name, param.occurrences[0]!.start)
    out.add(`: ${orNull(typeText(param, "write"), param.nullable)}\n`)
  }
  out.add("}\n")
  if (columns.length === 0) out.add("export type Row = never\n")
  else {
    out.add("export interface Row {\n")
    for (const column of columns) {
      out.add("  ")
      writeColumnName(out, column)
      out.add(`: ${orNull(typeText(column, "read"), column.nullable)}\n`)
    }
    out.add("}\n")
  }
  out.add(`declare const query: SqlFile<Params, Row, ${JSON.stringify(dialect)}>\n`)
  out.add("export default query\n")
}

/** The declaration file of a described SQL file, for a TypeScript that asks no content mapper. */
export function emitDeclarations(described: DescribedFile, schema: SchemaImport): string {
  const out = new Writer(described.file.text)
  writeModule(out, described, schema)
  return out.text
}

/** The TypeScript a described SQL file stands for. */
export function emitTypes(described: DescribedFile, schema: SchemaImport): VirtualModule {
  const { params, columns } = described
  const out = new Writer(described.file.text)
  writeModule(out, described, schema)
  const repeated = params.filter((param) => param.occurrences.length > 1)
  if (repeated.length > 0) {
    out.add("declare const params: Params\n")
    for (const { name, occurrences } of repeated) {
      for (const { start } of occurrences.slice(1)) {
        out.add("params.")
        out.same(name, start)
        out.add("\n")
      }
    }
  }
  writeColumnReferences(out, columns)
  return out
}

// The query keeps its methods, so a callback on its rows is no error of its own in the caller.
const UNTYPED = `import type { SqlFileQuery } from "sumak/sql"
export type Params = any
export type Row = any
declare const query: (db: any, params?: any) => SqlFileQuery<any>
export default query
`

/**
 * A module whose one type error is the problem, at its place in the file. A diagnostic of the
 * mapper would count as a syntax error, and TypeScript reports nothing else beside those.
 */
export function emitProblem(
  problem: Pick<SqlFileProblem, "message" | "span">,
  source: string,
): VirtualModule {
  const out = new Writer(source)
  const message = problem.message.replaceAll('"', "").replaceAll(/\s+/g, " ").trim()
  out.add("export const ")
  out.atom("sumak_sql_error", problem.span)
  out.add(
    `: ${JSON.stringify(message === "" ? "the statement cannot be described" : message)} = ""\n`,
  )
  out.add(UNTYPED)
  return out
}

/** What a file is while its project has no schema to check it against. */
export function emitUntyped(): VirtualModule {
  return { text: UNTYPED, mappings: [] }
}

/** What a schema written in SQL is while it cannot be read: its problem is on the option. */
export function emitUntypedSchema(): VirtualModule {
  return { text: "export declare const schema: any\nexport default schema\n", mappings: [] }
}
