import type { JsonElementType } from "../ast/nodes.ts"
import type { SQLDialect } from "../types.ts"
import { quoteIdentifier } from "./identifier.ts"
import { jsonElementSql } from "./json-element.ts"

const NUL = String.fromCodePoint(0)

export const RAW_SENTINEL_RE = new RegExp(
  `${NUL}SUMAK_(?:PARAM_(\\d+)|IDENT:([^${NUL}]*)|LIT:([^${NUL}]*)|EXPR_(\\d+)|NAME:([^${NUL}]*)|ELEMENT:([^${NUL}]*))${NUL}`,
  "g",
)

export const RAW_SENTINEL_START = "\u0000SUMAK_"

export function paramSentinel(index: number): string {
  return `\u0000SUMAK_PARAM_${index}\u0000`
}

/** Placeholder the printer replaces with the SQL of one expression of the node. */
export function exprSentinel(index: number): string {
  return `\u0000SUMAK_EXPR_${index}\u0000`
}

/** A (qualified) identifier as the database spells it: never mapped from a schema key. */
export function nameSentinel(parts: readonly string[]): string {
  return `\u0000SUMAK_NAME:${encodeURIComponent(JSON.stringify(parts))}\u0000`
}

/** Placeholder the printer replaces with the dialect's quoting of a (qualified) identifier. */
export function identSentinel(parts: readonly string[]): string {
  return `\u0000SUMAK_IDENT:${encodeURIComponent(JSON.stringify(parts))}\u0000`
}

/** Placeholder for the value column of a JSON table function, converted as `jsonElementSql` says. */
export function elementSentinel(parts: readonly string[], element: JsonElementType): string {
  return `\u0000SUMAK_ELEMENT:${encodeURIComponent(JSON.stringify([element, ...parts]))}\u0000`
}

/** Placeholder the printer replaces with the dialect's spelling of a literal. */
export function literalSentinel(value: string | number | boolean | null): string {
  // JSON turns NaN and Infinity into null and refuses bigint.
  const json =
    typeof value === "number"
      ? { number: String(value) }
      : typeof value === "boolean" || value === null
        ? value
        : String(value)
  return `\u0000SUMAK_LIT:${encodeURIComponent(JSON.stringify(json))}\u0000`
}

export function decodeIdentSentinel(encoded: string): string[] {
  return JSON.parse(decodeURIComponent(encoded)) as string[]
}

export function decodeLiteralSentinel(encoded: string): string | number | boolean | null {
  const json = JSON.parse(decodeURIComponent(encoded)) as
    | string
    | boolean
    | null
    | { readonly number: string }
  return typeof json === "object" && json !== null ? Number(json.number) : json
}

export type SentinelValue = string | number | boolean | null

/** What fills the placeholders of a raw text; called in text order. */
export interface SentinelPrinter {
  readonly param: (index: number) => string
  readonly expr: (index: number) => string
  readonly literal: (value: SentinelValue) => string
}

export function hasParamSentinel(sql: string): boolean {
  return sql.includes("\u0000SUMAK_PARAM_")
}

export function resolveRawSentinels(
  sql: string,
  dialect: SQLDialect,
  print: SentinelPrinter,
): string {
  if (sql.indexOf(RAW_SENTINEL_START) === -1) return sql
  const quoted = (parts: readonly string[]): string =>
    parts.map((part) => quoteIdentifier(part, dialect)).join(".")
  return sql.replace(
    RAW_SENTINEL_RE,
    (
      _m,
      param?: string,
      ident?: string,
      lit?: string,
      expr?: string,
      name?: string,
      element?: string,
    ) => {
      if (param !== undefined) return print.param(Number(param))
      if (expr !== undefined) return print.expr(Number(expr))
      if (lit !== undefined) return print.literal(decodeLiteralSentinel(lit))
      if (element !== undefined) {
        const [type, ...parts] = decodeIdentSentinel(element) as [JsonElementType, ...string[]]
        const value = quoted(parts)
        return (
          jsonElementSql(dialect, type, value, quoted([...parts.slice(0, -1), "type"])) ?? value
        )
      }
      return quoted(decodeIdentSentinel((ident ?? name)!))
    },
  )
}
