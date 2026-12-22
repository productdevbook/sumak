import type { ASTNode, JsonFromNode, SelectNode } from "../ast/nodes.ts"
import { ResultDecodeError } from "../errors.ts"
import { rebuilder } from "../query/json-shape.ts"
import { jsonTextCodec, NO_FRAME, OutputTags } from "../query/output-tags.ts"
import type { JsonColumn, NestedOutput, OutputTag } from "../query/output-tags.ts"
import type { CodecTables } from "../query/param-codecs.ts"
import { statementRefs } from "../query/scope-resolve.ts"
import { jsonCodec, jsonResultCodec, parseJson } from "../schema/codec.ts"
import type { SQLDialect } from "../types.ts"
import { hasCutAggregate, PACKET_COLUMN } from "../utils/json-aggregate.ts"
import { parseJsonText } from "../utils/json-text.ts"
import { utf8Length } from "../utils/utf8.ts"
import type { Row } from "./types.ts"

interface PlannedColumn {
  readonly key: string
  readonly decode: (value: unknown) => unknown
}

/** A column that holds the rows of a nested query. */
export interface NestedPlan {
  readonly key: string
  readonly kind: JsonFromNode["kind"]
  readonly query: SelectNode
  readonly nested: readonly NestedPlan[]
}

/** The columns of a result whose values need decoding, keyed by the output name. */
export interface ResultPlan {
  readonly columns: readonly PlannedColumn[]
  /** A column decodes to a `bigint`: a driver that can read integers exactly should. */
  readonly bigint: boolean
  readonly nested: readonly NestedPlan[]
  /** The outputs that are JSON; MariaDB sends the values of some as text. */
  readonly json?: readonly string[]
  /**
   * The outputs that hold a JSON aggregate the server may have cut (MariaDB). The rows carry
   * `sumak_packet`, the size it cuts at.
   */
  readonly aggregates?: readonly string[]
  /** The same for a text aggregate, whose value is not parsed. Set only next to `aggregates`. */
  readonly texts?: readonly string[]
}

type DecodedColumn = Pick<OutputTag, "codec" | "table" | "column">

function withLocation(error: ResultDecodeError, tag: DecodedColumn): ResultDecodeError {
  return new ResultDecodeError({
    codec: error.codec,
    reason: error.reason,
    table: tag.table,
    column: tag.column,
    cause: error.cause,
  })
}

type Decoder = (value: unknown) => unknown

/** What turns a driver's value of a column into its own; `undefined` when it passes through. */
export function decoderOf(tag: DecodedColumn, dialect: SQLDialect): Decoder | undefined {
  const { codec } = tag
  if (codec === undefined || codec.passes?.decode?.includes(dialect)) return undefined
  return (value) => {
    try {
      return codec.decode(value, dialect)
    } catch (error) {
      throw error instanceof ResultDecodeError ? withLocation(error, tag) : error
    }
  }
}

/** The value of a property of a nested object: rebuilt from its JSON form, then through its codec. */
function propertyDecoder(column: JsonColumn, dialect: SQLDialect): Decoder | undefined {
  const { shape, tag } = column
  if (tag.nested !== undefined) return nestedDecoder(tag.nested, column.name, dialect)
  const embedded = tag.codec === jsonCodec || tag.codec === jsonResultCodec
  const decode =
    shape === "json" && embedded && dialect !== "mssql" ? undefined : decoderOf(tag, dialect)
  const rebuild = rebuilder(shape, tag.codec, dialect)
  if (rebuild === undefined || decode === undefined) return rebuild ?? decode
  return (value) => decode(rebuild(value))
}

function nestedDecoder(nested: NestedOutput, key: string, dialect: SQLDialect): Decoder {
  const columns: PlannedColumn[] = []
  for (const output of nested.outputs) {
    const decode = propertyDecoder(output, dialect)
    if (decode !== undefined) columns.push({ key: output.name, decode })
  }
  const refuse = (reason: string): never => {
    throw new ResultDecodeError({ codec: "json", reason, column: key })
  }
  const object = (value: unknown): Row => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return refuse("an element is not an object: the database cut the JSON")
    }
    decodeRow(columns, value as Row)
    return value as Row
  }
  return (value) => {
    let parsed: unknown = value
    if (typeof value === "string") {
      try {
        parsed = parseJson("json", value)
      } catch (error) {
        return refuse(error instanceof ResultDecodeError ? error.reason : String(error))
      }
    }
    if (nested.kind === "object") {
      // MariaDB has no form for one object, so it sends an array of at most one.
      const first: unknown = Array.isArray(parsed) ? (parsed as unknown[]).at(0) : parsed
      return first === undefined || (first === null && !Array.isArray(parsed))
        ? null
        : object(first)
    }
    return Array.isArray(parsed)
      ? parsed.map(object)
      : refuse("the database did not return a JSON array")
  }
}

function nestedPlans(tags: Iterable<readonly [string, OutputTag]>): NestedPlan[] {
  const out: NestedPlan[] = []
  for (const [key, { nested }] of tags) {
    if (nested === undefined) continue
    out.push({
      key,
      kind: nested.kind,
      query: nested.query,
      nested: nestedPlans(nested.outputs.map((o) => [o.name, o.tag] as const)),
    })
  }
  return out
}

const EMPTY: ResultPlan = Object.freeze({
  columns: Object.freeze([]),
  bigint: false,
  nested: Object.freeze([]),
})

/**
 * What decoding a statement's rows needs, from its AST and the schema. A column with a plain
 * reference, an alias or a join resolves to its schema column; a computed one carries a tag from
 * the function that makes it; anything else passes through. @internal
 */
export function buildResultPlan(
  node: ASTNode,
  tables: CodecTables,
  dialect: SQLDialect,
  options?: { readonly mariadb: boolean },
): ResultPlan {
  const mariadb = options?.mariadb === true
  const tags = new OutputTags(tables, dialect, mariadb)
  let outputs: ReadonlyMap<string, OutputTag>
  switch (node.type) {
    case "select":
      outputs = tags.select(node, NO_FRAME).tags
      break
    case "insert":
    case "update":
    case "delete": {
      if (node.returning.length === 0) return EMPTY
      const frame = tags.frame(node, statementRefs(node), NO_FRAME)
      const { sources } = frame.scopes[0]!
      // The builder names the table of a column two sources share, so a bare name is the target's
      // even next to a source the schema does not know.
      const { opaque } = tags.frame(node, [node.table], NO_FRAME).scopes[0]!
      outputs = tags.outputs(node.returning, { ...frame, scopes: [{ sources, opaque }] }).tags
      break
    }
    case "merge":
      if (node.returning.length === 0) return EMPTY
      outputs = tags.outputs(node.returning, tags.frame(node, [node.target], NO_FRAME)).tags
      break
    default:
      return EMPTY
  }
  const columns: PlannedColumn[] = []
  let bigint = false
  const guarded = mariadb && hasCutAggregate(node)
  const cut = (kind: OutputTag["aggregate"]): string[] =>
    [...outputs].filter(([, tag]) => tag.aggregate === kind).map(([key]) => key)
  for (const [key, tag] of outputs) {
    if (tag.codec?.name.startsWith("bigint")) bigint = true
    // takeAggregates() has parsed this one; a JSON string would be parsed twice.
    if (tag.nested === undefined && tag.aggregate === "json" && tag.codec === jsonTextCodec) {
      continue
    }
    const decode =
      tag.nested === undefined ? decoderOf(tag, dialect) : nestedDecoder(tag.nested, key, dialect)
    if (decode !== undefined) columns.push({ key, decode })
  }
  const nested = nestedPlans(outputs)
  const json = mariadb
    ? [...outputs]
        .filter(
          ([, t]) =>
            (t.codec === jsonCodec || t.codec === jsonResultCodec) &&
            !t.nested &&
            t.aggregate === undefined,
        )
        .map(([key]) => key)
    : []
  return {
    columns,
    bigint,
    nested,
    ...(json.length === 0 ? {} : { json }),
    ...(guarded ? { aggregates: cut("json"), texts: cut("text") } : {}),
  }
}

function decodeRow(columns: readonly PlannedColumn[], row: Row): void {
  for (const column of columns) {
    const value = row[column.key]
    if (value !== null && value !== undefined) row[column.key] = column.decode(value)
  }
}

function assertWhole(value: string, packet: number, kind: "json" | "text", key: string): void {
  if (value.length * 3 >= packet - 8 && utf8Length(value) >= packet - 8) {
    throw new ResultDecodeError({
      codec: kind,
      reason: `the ${kind === "json" ? "JSON" : "STRING_AGG"} aggregate reached max_allowed_packet (${packet} bytes), where MariaDB cuts it; aggregate fewer rows or raise max_allowed_packet`,
      column: key,
    })
  }
}

function takeAggregates(
  row: Row,
  aggregates: readonly string[],
  texts: readonly string[] = [],
): void {
  const packet = Number(row[PACKET_COLUMN])
  delete row[PACKET_COLUMN]
  for (const key of texts) {
    const value = row[key]
    if (typeof value === "string") assertWhole(value, packet, "text", key)
  }
  for (const key of aggregates) {
    const value = row[key]
    if (typeof value !== "string") continue
    assertWhole(value, packet, "json", key)
    try {
      row[key] = parseJsonText(value)
    } catch {
      throw new ResultDecodeError({
        codec: "json",
        reason: "the text is not valid JSON",
        column: key,
      })
    }
  }
}

/** Decodes the rows in place and returns them. @internal */
export function applyResultPlan(plan: ResultPlan, rows: Row[]): Row[] {
  const { columns, aggregates, texts } = plan
  if (aggregates !== undefined) for (const row of rows) takeAggregates(row, aggregates, texts)
  if (columns.length > 0) for (const row of rows) decodeRow(columns, row)
  return rows
}
