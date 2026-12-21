import { param } from "../ast/expression.ts"
import { count } from "../ast/function-nodes.ts"
import type { CastNode, ExpressionNode, SelectNode } from "../ast/nodes.ts"
import type { RunOptions } from "../driver/execute.ts"
import type { Row } from "../driver/types.ts"
import {
  ConflictingClausesError,
  InvalidArgumentError,
  InvalidCursorError,
  InvalidQueryError,
} from "../errors.ts"
import { schemaTableKeys, tableKey } from "../plugin/table-key.ts"
import { mapColumnType } from "../printer/ddl-types.ts"
import { STANDARD_FUNCTIONS } from "../printer/function-tables.ts"
import { collectSetOperationCtes, withoutCtes } from "../printer/set-operation.ts"
import type { Codec, Wire } from "../schema/codec.ts"
import type { ColumnDef } from "../schema/column.ts"
import { nameMapOf } from "../schema/name-map.ts"
import { normalizeKeyDef } from "../schema/table.ts"
import type { NormalizedTable } from "../schema/table.ts"
import type { SQLDialect } from "../types.ts"
import type { QueryContext } from "./context.ts"
import { and, Expression, or, withAlias } from "./expression.ts"
import type { OrderTerm } from "./expression.ts"
import { deepFreeze } from "./freeze.ts"

/** What `.page()` returns: one page and the cursors of the pages next to it. */
export interface CursorPage<O> {
  /** The rows in the order of the keys, whichever way the page was read. */
  readonly rows: O[]
  readonly hasNext: boolean
  readonly hasPrev: boolean
  /** The position of the first row, for `before`; `null` when the page is empty. */
  readonly startCursor: string | null
  /** The position of the last row, for `after`; `null` when the page is empty. */
  readonly endCursor: string | null
}

/** What `.paginate()` returns: one page and the size of the whole result. */
export interface OffsetPage<O> {
  readonly rows: O[]
  /** The number of rows without the page. */
  readonly total: number
  readonly page: number
  readonly pageSize: number
  readonly pageCount: number
}

export interface CursorPageOptions extends RunOptions {
  /** The `endCursor` of the page before this one. `null` reads the first page. */
  after?: string | null | undefined
  /** The `startCursor` of the page after this one. */
  before?: string | null | undefined
  /** Signs the cursors, so a reader of one cannot change it. */
  secret?: string | undefined
}

export interface OffsetPageOptions extends RunOptions {
  /** From 1. */
  page: number
  pageSize: number
}

export function positiveInteger(value: unknown, name: string): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1) return value
  const shown = typeof value === "string" ? JSON.stringify(value) : String(value)
  throw new InvalidArgumentError(`${name} needs an integer from 1, got ${shown}`)
}

// ── Total ───────────────────────────────────────────────────────────────

const AGGREGATES: ReadonlySet<string> = new Set([
  "COUNT",
  "SUM",
  "AVG",
  "MIN",
  "MAX",
  "ANY_VALUE",
  "GROUPING",
  "STDDEV",
  "STDDEV_POP",
  "STDDEV_SAMP",
  "VARIANCE",
  "VAR_POP",
  "VAR_SAMP",
  "CORR",
  "COVAR_POP",
  "COVAR_SAMP",
  "REGR_SLOPE",
  "REGR_INTERCEPT",
  "REGR_R2",
  "STRING_AGG",
  "GROUP_CONCAT",
  "ARRAY_AGG",
  "JSON_AGG",
  "JSONB_AGG",
  "JSON_ARRAYAGG",
  "JSON_GROUP_ARRAY",
  "JSON_GROUP_OBJECT",
  "JSON_OBJECT_AGG",
  "PERCENTILE_CONT",
  "PERCENTILE_DISC",
  "MODE",
  "BIT_AND",
  "BIT_OR",
  "BIT_XOR",
  "BOOL_AND",
  "BOOL_OR",
])

const SET_RETURNING: ReadonlySet<string> = new Set(["UNNEST", "REGEXP_MATCHES"])

function someFunction(value: unknown, test: (name: string) => boolean, raw: boolean): boolean {
  if (Array.isArray(value)) return value.some((item) => someFunction(item, test, raw))
  if (typeof value !== "object" || value === null) return false
  const node = value as { type?: unknown }
  if (node.type === "raw") {
    return raw || someFunction((value as { exprs?: unknown }).exprs, test, raw)
  }
  if (node.type === "select" || node.type === "exists" || node.type === "param") return false
  if (node.type === "window_function") {
    const { fn, ...over } = value as { fn: object }
    return [...Object.values(fn), ...Object.values(over)].some((v) => someFunction(v, test, raw))
  }
  if (node.type === "function_call" && test((value as { name: string }).name.toUpperCase())) {
    return true
  }
  return Object.values(value).some((v) => someFunction(v, test, raw))
}

export function hasAggregate(columns: readonly ExpressionNode[]): boolean {
  return someFunction(columns, (name) => AGGREGATES.has(name), false)
}

/** Whether the select list may change the number of rows: an unknown function or raw SQL may. */
function mayChangeRowCount(columns: readonly ExpressionNode[]): boolean {
  return someFunction(
    columns,
    (name) => AGGREGATES.has(name) || SET_RETURNING.has(name) || !STANDARD_FUNCTIONS.has(name),
    true,
  )
}

export const TOTAL = "sumak_total"

/** The statement that counts the rows of `query`. */
export function totalQuery(query: SelectNode): SelectNode {
  const { limit: _limit, offset: _offset, lock: _lock, ...rest } = query
  // Without DISTINCT ON a dialect numbers the rows, and that needs the order.
  const node: SelectNode = { ...rest, orderBy: query.distinctOn === undefined ? [] : query.orderBy }
  const columns = [withAlias(count(), TOTAL)]
  const grouped =
    node.distinct ||
    node.groupBy.length > 0 ||
    node.having !== undefined ||
    node.setOp !== undefined ||
    mayChangeRowCount(node.columns)
  if (!grouped) {
    const { windows: _windows, ...counted } = node
    return deepFreeze({ ...counted, columns })
  }
  // SQL Server takes no WITH inside a derived table, and OPTION only at the end of the statement.
  const { options, ...inner } = node
  return deepFreeze({
    type: "select",
    distinct: false,
    columns,
    from: { type: "subquery", query: withoutCtes(inner), alias: "sumak_t" },
    joins: [],
    groupBy: [],
    orderBy: [],
    ctes: collectSetOperationCtes(node),
    ...(node.flags === undefined ? {} : { flags: node.flags }),
    ...(node.label === undefined ? {} : { label: node.label }),
    ...(options === undefined ? {} : { options }),
  })
}

// ── Keys ────────────────────────────────────────────────────────────────

type KeyKind = "integer" | "bigint" | "float" | "boolean" | "string" | "exact"

interface PageKey {
  readonly term: OrderTerm<unknown>
  readonly name: string
  readonly kind: KeyKind
  /** The type the database gives the column. */
  readonly native: string
}

const KINDS: Readonly<Record<string, KeyKind>> = {
  smallint: "integer",
  int: "integer",
  integer: "integer",
  serial: "integer",
  tinyint: "integer",
  mediumint: "integer",
  year: "integer",
  bigint: "bigint",
  bigserial: "bigint",
  real: "float",
  double: "float",
  "double precision": "float",
  boolean: "boolean",
  text: "string",
  varchar: "string",
  char: "string",
  uuid: "string",
  nvarchar: "string",
  timestamp: "exact",
  timestamptz: "exact",
  datetime: "exact",
  datetime2: "exact",
  datetimeoffset: "exact",
  date: "exact",
  time: "exact",
  numeric: "exact",
  decimal: "exact",
  money: "exact",
}

const NO_ORDER = /^(?:json|jsonb|bytea|blob|vector|geometry|interval)$|\[\]$/

function kindOf(def: ColumnDef, native: string, dialect: SQLDialect): KeyKind | undefined {
  // MySQL sorts an ENUM by position and compares it by text.
  if (native.startsWith("enum(")) return undefined
  if (def.enumName !== undefined || def.oneOf !== undefined) return "string"
  const type = (def.dialectTypes === undefined ? def.dataType : native)
    .toLowerCase()
    .replace(/\(.*\)/, "")
    .replace(/ unsigned$/, "")
    .trim()
  if (NO_ORDER.test(type)) return undefined
  const kind = KINDS[type]
  // PostgreSQL writes every other type as text and reads it back from text.
  if (dialect === "pg") return kind === undefined || kind === "float" ? "exact" : kind
  return kind
}

function isUnique(table: NormalizedTable, keys: ReadonlySet<string>): boolean {
  const columns = Object.entries(table.columns)
  const primary = columns.filter(([, c]) => c._def.isPrimaryKey).map(([name]) => name)
  const { primaryKey, uniques } = table.constraints ?? {}
  const sets = [
    primary,
    primaryKey === undefined ? [] : normalizeKeyDef(primaryKey).columns,
    ...(uniques ?? []).map((u) => normalizeKeyDef(u).columns),
    ...columns.filter(([, c]) => c._def.isUnique).map(([name]) => [name]),
  ]
  return sets.some((set) => set.length > 0 && set.every((name) => keys.has(name)))
}

/**
 * Whether an output has the name the database gives a column without being that column: ORDER BY
 * would read the output. Only PostgreSQL tells names apart by case.
 */
function hides(
  output: ExpressionNode,
  column: string,
  databaseName: string,
  table: NormalizedTable,
  dialect: SQLDialect,
): boolean {
  const fold = (name: string): string => (dialect === "pg" ? name : name.toLowerCase())
  const taken = (name: string): boolean => fold(name) === fold(databaseName)
  if (output.type === "star") {
    return Object.keys(table.columns).some((key) => key !== column && taken(key))
  }
  const value = output.type === "aliased_expr" ? output.expr : output
  if (value.type === "column_ref" && value.column === column) return false
  const name =
    (output as { alias?: string }).alias ?? (value.type === "column_ref" ? value.column : undefined)
  return name !== undefined && taken(name)
}

/** Whether a plugin hides the key: by its own name, or by the name an output gives it. */
function isMasked(ctx: QueryContext, query: SelectNode, alias: string, column: string): boolean {
  const { masks } = ctx
  if (masks === undefined) return false
  if (masks(column)) return true
  return query.columns.some((output) => {
    const value = output.type === "aliased_expr" ? output.expr : output
    if (value.type !== "column_ref" || value.column !== column) return false
    if (value.table !== undefined && value.table !== alias) return false
    const name = output.type === "aliased_expr" ? output.alias : value.alias
    return name !== undefined && masks(name)
  })
}

export function pageKeys(
  ctx: QueryContext,
  query: SelectNode,
  alias: string,
  terms: readonly OrderTerm<unknown>[],
): PageKey[] {
  const fail = (reason: string): never => {
    throw new InvalidQueryError(`.page(): ${reason}`)
  }
  if (
    query.distinct ||
    query.groupBy.length > 0 ||
    query.having !== undefined ||
    query.setOp !== undefined ||
    hasAggregate(query.columns)
  ) {
    throw new ConflictingClausesError(
      ".page() pages the rows of the FROM table: it does not combine with distinct, groupBy, having, a set operation or an aggregate. Use .paginate().",
    )
  }
  if (query.joins.some((j) => j.joinType === "RIGHT" || j.joinType === "FULL")) {
    fail("a RIGHT or FULL join adds rows with no key; use a LEFT join")
  }
  const from = query.from
  const known = schemaTableKeys(ctx.schema)
  const key = from?.type === "table_ref" && known !== undefined ? tableKey(from, known) : undefined
  const table =
    key === undefined || query.ctes.some((c) => c.name === key)
      ? undefined
      : ctx.schema?.normalized[key]
  if (table === undefined) return fail("the FROM of the query must be a table of the schema")

  const dialect = ctx.dialect.name
  const names = ctx.schema === undefined ? undefined : nameMapOf(ctx.schema)
  const keys = terms.map((term): PageKey => {
    const { node } = term
    const own = node.type === "column_ref" && node.table === alias ? node.column : undefined
    const def =
      own !== undefined && Object.hasOwn(table.columns, own) ? table.columns[own]!._def : undefined
    if (own === undefined || def === undefined) {
      return fail(`every key must be a column of "${key}"`)
    }
    if (isMasked(ctx, query, alias, own)) {
      return fail(
        `"${own}" is masked, and a cursor would hold its real value; page by another column, such as the primary key`,
      )
    }
    if (!def.isNotNull && !def.isPrimaryKey) {
      return fail(`"${own}" can be NULL, and a key must not; use a .notNull() column`)
    }
    const { dataType, dialectTypes, oneOf, enumName } = def
    const { type: native } = mapColumnType(dialect, dataType, dialectTypes, {
      ...(oneOf === undefined ? {} : { oneOf }),
      ...(enumName === undefined ? {} : { enumName }),
    })
    const kind = kindOf(def, native, dialect)
    if (kind === undefined) return fail(`"${own}" (${native}) cannot be a key on ${dialect}`)
    const databaseName = names?.tables[key!]?.toDb.get(own) ?? own
    const outputs: readonly ExpressionNode[] =
      query.columns.length === 0 ? [{ type: "star" }] : query.columns
    if (
      query.joins.length === 0 &&
      outputs.some((c) => hides(c, own, databaseName, table, dialect))
    ) {
      return fail(
        `the select list names another value "${databaseName}", which ORDER BY would read; rename it`,
      )
    }
    return { term, name: own, kind, native }
  })
  if (!isUnique(table, new Set(keys.map((k) => k.name)))) {
    fail(`the keys must include the primary key or a unique constraint of "${key}"`)
  }
  return keys
}

const hiddenName = (i: number): string => `sumak_c${i}`

/** The key columns, under names no row shows. */
export function hiddenColumns(keys: readonly PageKey[]): ExpressionNode[] {
  return keys.map(({ term, kind, native }, i) => {
    const expr: ExpressionNode =
      kind === "exact"
        ? { type: "cast", expr: term.node, dataType: native, exact: "text" }
        : kind === "bigint"
          ? { type: "cast", expr: term.node, dataType: "text" }
          : term.node
    return deepFreeze(withAlias(expr, hiddenName(i)))
  })
}

export function withoutHidden(keys: readonly PageKey[], row: Row): Row {
  const out = { ...row }
  for (let i = 0; i < keys.length; i++) delete out[hiddenName(i)]
  return out
}

type KeyValue = string | number | boolean

function keyValue({ kind, name }: PageKey, value: unknown): KeyValue {
  const integer = typeof value === "bigint" || (typeof value === "string" && value.trim() !== "")
  switch (kind) {
    case "integer":
    case "float":
      if (typeof value === "number" || integer) {
        const n = Number(value)
        if (Number.isFinite(n)) return n
      }
      break
    case "boolean":
      if (typeof value === "boolean") return value
      if (typeof value === "number" || typeof value === "bigint") return Number(value) !== 0
      break
    case "exact":
      // SQLite keeps a numeric column as a number.
      if (typeof value === "number") return value
      if (typeof value === "string" || typeof value === "bigint") return String(value)
      break
    default:
      if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
        return String(value)
      }
  }
  throw new InvalidQueryError(
    `.page(): the driver returned ${value === null ? "null" : `a ${typeof value}`} for the key "${name}"`,
  )
}

function isKeyValue({ kind }: PageKey, value: unknown, dialect: SQLDialect): value is KeyValue {
  switch (kind) {
    case "integer":
      return Number.isSafeInteger(value)
    case "float":
      return Number.isFinite(value)
    case "boolean":
      return typeof value === "boolean"
    case "bigint":
      return typeof value === "string" && /^-?\d{1,20}$/.test(value)
    case "exact":
      return typeof value === "string" || (dialect === "sqlite" && Number.isFinite(value))
    default:
      return typeof value === "string"
  }
}

/** The value is already what the database stores, so the codec of the column must not run. */
const STORED: Codec = {
  name: "cursor",
  encode: (value) => value as Wire,
  decode: (value) => value,
  passes: { encode: ["pg", "mysql", "mssql"] },
}

function bound({ kind, native, name }: PageKey, value: KeyValue): Expression<unknown> {
  const wire = kind === "bigint" ? BigInt(value) : value
  const encoded: Codec =
    kind === "boolean"
      ? { ...STORED, encode: (v, d) => (d === "sqlite" ? Number(v) : v) as Wire }
      : STORED
  const node = param(0, wire, encoded, name)
  if (kind !== "exact") return new Expression(node)
  const cast: CastNode = { type: "cast", expr: node, dataType: native, exact: "value" }
  return new Expression(cast)
}

/** The rows on one side of a position. */
export function beyond(
  keys: readonly PageKey[],
  values: readonly KeyValue[],
  backward: boolean,
): Expression<boolean> {
  const compare = (i: number, op: "eq" | "gt" | "lt"): Expression<boolean> =>
    new Expression<unknown>(keys[i]!.term.node)[op](bound(keys[i]!, values[i]!) as never)
  return or(
    ...keys.map(({ term }, i) =>
      and(
        ...keys.slice(0, i).map((_, j) => compare(j, "eq")),
        compare(i, (term.direction === "ASC") !== backward ? "gt" : "lt"),
      ),
    ),
  )
}

// ── Cursors ─────────────────────────────────────────────────────────────

function base64url(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) return undefined
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"))
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0))
  return base64url(bytes) === text ? bytes : undefined
}

const utf8 = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text)

function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", utf8(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ])
}

const orderingOf = (keys: readonly PageKey[]): string[] =>
  keys.map(({ name, term }) => `${name}:${term.direction.toLowerCase()}`)

export async function cursorOf(
  keys: readonly PageKey[],
  row: Row,
  secret: string | undefined,
): Promise<string> {
  const c = keys.map((key, i) => keyValue(key, row[hiddenName(i)]))
  const payload = base64url(utf8(JSON.stringify({ v: 1, k: orderingOf(keys), c })))
  if (secret === undefined) return payload
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret), utf8(payload))
  return `${payload}.${base64url(new Uint8Array(signature))}`
}

function parsed(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  } catch {
    return undefined
  }
}

async function valuesOf(
  keys: readonly PageKey[],
  cursor: unknown,
  secret: string | undefined,
  dialect: SQLDialect,
): Promise<KeyValue[]> {
  if (typeof cursor !== "string") throw new InvalidCursorError("it is not a string")
  const [payload = "", signature, ...more] = cursor.split(".")
  if (secret === undefined && signature !== undefined) {
    throw new InvalidCursorError("it is signed and no secret was given")
  }
  if (secret !== undefined) {
    const mac = signature === undefined || more.length > 0 ? undefined : fromBase64url(signature)
    const signed =
      mac !== undefined &&
      (await crypto.subtle.verify("HMAC", await hmacKey(secret), mac, utf8(payload)))
    if (!signed) throw new InvalidCursorError("its signature is missing or wrong")
  }
  const bytes = fromBase64url(payload)
  const content = bytes === undefined ? undefined : parsed(bytes)
  if (typeof content !== "object" || content === null) {
    throw new InvalidCursorError("it cannot be read")
  }
  const { v, k, c } = content as { v?: unknown; k?: unknown; c?: unknown }
  if (v !== 1) throw new InvalidCursorError("it is of another version")
  if (JSON.stringify(k) !== JSON.stringify(orderingOf(keys))) {
    throw new InvalidCursorError("it belongs to another ordering")
  }
  if (!Array.isArray(c) || c.length !== keys.length) {
    throw new InvalidCursorError("it has the wrong number of values")
  }
  if (!keys.every((key, i) => isKeyValue(key, c[i], dialect))) {
    throw new InvalidCursorError("a value has the wrong type")
  }
  return c as KeyValue[]
}

/** The position `after` or `before` names; `undefined` for the first page. */
export async function positionOf(
  keys: readonly PageKey[],
  { after, before, secret }: CursorPageOptions,
  dialect: SQLDialect,
): Promise<{ backward: boolean; values: KeyValue[] } | undefined> {
  const forward = after !== undefined && after !== null
  const backward = before !== undefined && before !== null
  if (forward && backward) {
    throw new ConflictingClausesError(".page() takes after or before, not both.")
  }
  if (secret !== undefined && (typeof secret !== "string" || secret === "")) {
    throw new InvalidArgumentError(".page(): secret must be a string that is not empty.")
  }
  if (!forward && !backward) return undefined
  const values = await valuesOf(keys, forward ? after : before, secret, dialect)
  return { backward, values }
}
