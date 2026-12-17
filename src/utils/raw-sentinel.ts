import type { SQLDialect } from "../types.ts"
import { quoteIdentifier } from "./identifier.ts"
import { formatParam } from "./param.ts"

const NUL = String.fromCodePoint(0)

export const RAW_SENTINEL_RE = new RegExp(
  `${NUL}SUMAK_(?:PARAM_(\\d+)|IDENT:([^${NUL}]*)|LIT:([^${NUL}]*))${NUL}`,
  "g",
)

export const RAW_SENTINEL_START = "\u0000SUMAK_"

export function paramSentinel(index: number): string {
  return `\u0000SUMAK_PARAM_${index}\u0000`
}

/** Placeholder the printer replaces with the dialect's quoting of a (qualified) identifier. */
export function identSentinel(parts: readonly string[]): string {
  return `\u0000SUMAK_IDENT:${encodeURIComponent(JSON.stringify(parts))}\u0000`
}

/** Placeholder the printer replaces with the dialect's spelling of a literal. */
export function literalSentinel(value: string | number | boolean | null): string {
  return `\u0000SUMAK_LIT:${encodeURIComponent(JSON.stringify(value))}\u0000`
}

export function decodeIdentSentinel(encoded: string): string[] {
  return JSON.parse(decodeURIComponent(encoded)) as string[]
}

export function decodeLiteralSentinel(encoded: string): string | number | boolean | null {
  return JSON.parse(decodeURIComponent(encoded)) as string | number | boolean | null
}

export type SentinelValue = string | number | boolean | null

export function resolveRawSentinels(
  sql: string,
  dialect: SQLDialect,
  paramBase: number,
  printLiteral: (value: SentinelValue) => string,
): string {
  if (sql.indexOf(RAW_SENTINEL_START) === -1) return sql
  return sql.replace(RAW_SENTINEL_RE, (_m, param?: string, ident?: string, lit?: string) => {
    if (param !== undefined) return formatParam(paramBase + Number(param), dialect)
    if (ident !== undefined) {
      return decodeIdentSentinel(ident)
        .map((part) => quoteIdentifier(part, dialect))
        .join(".")
    }
    return printLiteral(decodeLiteralSentinel(lit!))
  })
}
