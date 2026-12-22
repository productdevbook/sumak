import { UnsafeInputError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import { quote, echo } from "./quote.ts"

/**
 * Escapes a string value for embedding between the quotes of a SQL string literal.
 * Single quotes are doubled on every dialect. MySQL also doubles backslashes, because its
 * default sql_mode reads `\'` as an escaped quote (Kysely CVE-2026-33442); PostgreSQL, SQLite
 * and SQL Server store a backslash as written. A NUL character cannot be stored by any of them.
 */
export function escapeStringLiteral(value: string, dialect: SQLDialect): string {
  if (value.includes("\0")) {
    throw new UnsafeInputError(
      `A string literal contains a NUL character, which ${dialect} cannot store. Remove it from the value.`,
    )
  }
  const quoted = value.replaceAll("'", "''")
  return dialect === "mysql" ? quoted.replaceAll("\\", "\\\\") : quoted
}

/** A complete string literal: `'…'`, or `N'…'` on SQL Server so non-ASCII text survives. */
export function quoteStringLiteral(value: string, dialect: SQLDialect): string {
  return `${dialect === "mssql" ? "N" : ""}'${escapeStringLiteral(value, dialect)}'`
}

/**
 * Validates that a SQL function name is safe (alphanumeric + underscores only).
 * Prevents injection via arbitrary function names like `sqlFn(userInput, ...)`.
 */
const SAFE_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

export function validateFunctionName(name: string): void {
  if (!SAFE_IDENTIFIER_RE.test(name)) {
    throw new UnsafeInputError(
      `Unsafe SQL function name: ${quote(name)}. Function names must be alphanumeric identifiers.`,
    )
  }
}

/** A collation name as it is printed: PostgreSQL and SQLite take it quoted, the others bare. */
export function collationName(name: string, dialect: SQLDialect): string {
  const quoted = dialect === "pg" || dialect === "sqlite"
  if (typeof name !== "string" || !(quoted ? /^[A-Za-z0-9_.@-]+$/ : /^[A-Za-z0-9_]+$/).test(name)) {
    throw new UnsafeInputError(
      `Unsafe collation name: ${echo(name)}. A ${dialect} collation name holds letters, digits and ${quoted ? "_ . @ -" : "_"} only.`,
    )
  }
  return quoted ? `"${name}"` : name
}

/**
 * Validates that a PostgreSQL extension name is safe — alphanumeric
 * plus underscore and hyphen (the latter is needed for `uuid-ossp`).
 * Without this guard `CREATE EXTENSION ${userInput}` would land
 * verbatim in DDL, so a payload like `"x; DROP TABLE users; --"` is
 * an immediate injection.
 */
const SAFE_EXTENSION_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/

export function validateExtensionName(name: string): void {
  if (!SAFE_EXTENSION_NAME_RE.test(name)) {
    throw new UnsafeInputError(
      `Unsafe extension name: ${quote(name)}. Extension names must be alphanumeric identifiers (underscore + hyphen allowed).`,
    )
  }
}

/**
 * Validates that an extension VERSION literal is safe. Real PG
 * extension versions are dotted+hyphenated semver-ish strings
 * (`"3.4.2"`, `"1.1-rc1"`) so the regex permits dots and hyphens in
 * addition to alphanumerics + underscores. The string ends up inside
 * a `'…'` SQL literal at print time, but we also gate the contents
 * up front to keep `'; DROP TABLE …` from sneaking into the slot via
 * an unbalanced quote.
 */
const SAFE_EXTENSION_VERSION_RE = /^[A-Za-z0-9._-]+$/

export function validateExtensionVersion(version: string): void {
  if (!SAFE_EXTENSION_VERSION_RE.test(version)) {
    throw new UnsafeInputError(
      `Unsafe extension version: ${quote(version)}. Versions must be alphanumeric (dot, underscore, hyphen allowed).`,
    )
  }
}

/**
 * Validates that a CAST data type is safe.
 *
 * Allowed shapes:
 *   - `INTEGER`, `TEXT` (bare identifier)
 *   - `VARCHAR(255)`, `NUMERIC(10, 2)` (base + precision)
 *   - `TIMESTAMP WITH TIME ZONE`, `DOUBLE PRECISION` (multi-word base)
 *   - `TIMESTAMP(6) WITH TIME ZONE` (precision + trailing suffix)
 *   - `INTEGER[]`, `TEXT[]`, `VARCHAR(255)[]` (array suffix)
 *
 * The optional suffix phrase (`WITH TIME ZONE`, etc.) has to allow
 * spaces-and-identifiers without allowing punctuation that could open
 * an injection path (no semicolons, no quotes, no parens after).
 */
const SAFE_DATA_TYPE_RE =
  /^[A-Za-z][A-Za-z0-9_ ]*(?:\((?:[0-9, ]*|[Mm][Aa][Xx])\))?(?:\s+[A-Za-z][A-Za-z0-9_ ]*)?(?:\[\]){0,6}$/

/**
 * Matches an `enum(...)` type where each value is a single-quoted
 * literal whose contents can only contain characters safe in a SQL
 * string literal after `escapeStringLiteral` doubling: any ASCII
 * printable EXCEPT a bare `'` (the enclosing quotes) or `\\`. Allows
 * doubled `''` and escaped `\\\\` as the encoding of the originals.
 * Enum values created via `enumType()` (`src/schema/column.ts`)
 * already flow through escapeStringLiteral; this regex re-verifies
 * that no raw `'` or `\\` sneaked in via direct AST construction.
 */
const SAFE_ENUM_TYPE_RE = /^enum\((?:'(?:''|\\\\|[^'\\])*'(?:,(?:'(?:''|\\\\|[^'\\])*'))*)?\)$/i

/** A PostGIS type names its shape: `geometry(Point,4326)`. */
const SAFE_SPATIAL_TYPE_RE = /^(?:geometry|geography)\([A-Za-z]{1,20}(?:,\d{1,6})?\)(?:\[\]){0,6}$/

const SAFE_QUOTED_TYPE_RE = /^"[A-Za-z_][A-Za-z0-9_]*"(?:\."[A-Za-z_][A-Za-z0-9_]*")?(?:\[\]){0,6}$/

export function validateDataType(dataType: string): void {
  if (SAFE_DATA_TYPE_RE.test(dataType)) return
  if (SAFE_QUOTED_TYPE_RE.test(dataType)) return
  if (SAFE_ENUM_TYPE_RE.test(dataType)) return
  if (SAFE_SPATIAL_TYPE_RE.test(dataType)) return
  throw new UnsafeInputError(
    `Unsafe CAST data type: ${quote(dataType)}. Data types must be standard SQL type identifiers.`,
  )
}

/**
 * Whitelist of SQL operator tokens allowed in raw splicing positions
 * (currently: PG `EXCLUDE` constraint element operators). Built from
 * the punctuation symbols PG accepts in user-defined and built-in
 * operators (`+ - * / < > = ~ ! @ # % ^ & | ? ` ASCII set), plus the
 * keyword operators that are commutative and useful in an EXCLUDE
 * constraint (`AND`, `OR` are deliberately omitted; they aren't
 * comparison operators). One-to-five-character runs are accepted;
 * longer chains are almost always either typos or smuggled-in
 * statement breaks. `--` and `/*` open a comment and are refused.
 *
 * Common operators this admits: `=`, `<`, `>`, `<=`, `>=`, `<>`, `!=`,
 * `&&` (range overlap), `<<`, `>>`, `&<`, `&>`, `<<=`, `>>=`, `?`,
 * `@>`, `<@`, `~`, `~*`, `!~`, `!~*`, `||`, `<->`, `->`, `->>`, `#>`,
 * `#>>`, `<->>>`.
 */
const SAFE_OPERATOR_RE = /^(?!.*(?:--|\/\*))[+\-*/<>=~!@#%^&|?`]{1,5}$/

export function validateOperator(operator: string): void {
  if (!SAFE_OPERATOR_RE.test(operator)) {
    throw new UnsafeInputError(
      `Unsafe SQL operator: ${quote(operator)}. Operators must be 1-5 punctuation characters that open no comment.`,
    )
  }
}
