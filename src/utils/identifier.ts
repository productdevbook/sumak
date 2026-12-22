import { capabilitiesFor } from "../dialect/capabilities.ts"
import { unsupportedForm } from "../dialect/features.ts"
import { MINIMUM_VERSIONS } from "../dialect/version.ts"
import { IdentifierTooLongError, UnsafeInputError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import { quote as quoteInput } from "./quote.ts"
import { utf8Length } from "./utf8.ts"

interface NameLimit {
  readonly name: number
  readonly alias: number
  readonly bytes: boolean
}

const NAME_LIMITS: Readonly<Record<SQLDialect, NameLimit | null>> = (() => {
  const of = (dialect: SQLDialect): NameLimit | null => {
    const c = capabilitiesFor(dialect, MINIMUM_VERSIONS[dialect])
    if (c.maxIdentifierLength === null || c.identifierLengthUnit === null) return null
    return {
      name: c.maxIdentifierLength,
      alias: c.maxAliasLength ?? c.maxIdentifierLength,
      bytes: c.identifierLengthUnit === "bytes",
    }
  }
  return { pg: of("pg"), mysql: of("mysql"), sqlite: of("sqlite"), mssql: of("mssql") }
})()

function assertLength(name: string, dialect: SQLDialect, alias: boolean): void {
  const limit = NAME_LIMITS[dialect]
  if (limit === null) return
  const max = alias ? limit.alias : limit.name
  if (name.length * 3 <= max) return
  if (name.length > max || (limit.bytes && utf8Length(name) > max)) {
    throw new IdentifierTooLongError({
      dialect,
      identifier: name,
      limit: max,
      unit: limit.bytes ? "bytes" : "characters",
    })
  }
}

/** Quotes an alias, or a qualifier that may be one; the limit is the one for aliases. */
export function quoteAlias(name: string, dialect: SQLDialect): string {
  assertLength(name, dialect, true)
  return quote(name, dialect)
}

export function quoteIdentifier(name: string, dialect: SQLDialect): string {
  assertLength(name, dialect, false)
  return quote(name, dialect)
}

const SURROGATE = /[\uD800-\uDFFF]/

function assertCharacters(name: string, dialect: SQLDialect): void {
  if (name.includes("\0")) {
    throw new UnsafeInputError(
      `the identifier ${quoteInput(name)} holds a NUL character; no database accepts it in a name`,
    )
  }
  if (dialect === "mysql" && SURROGATE.test(name)) {
    throw new UnsafeInputError(
      `the identifier ${quoteInput(name)} holds a character above U+FFFF; MySQL and MariaDB do not accept it in a name`,
    )
  }
}

function quote(name: string, dialect: SQLDialect): string {
  assertCharacters(name, dialect)
  switch (dialect) {
    case "pg":
    case "sqlite":
      return `"${name.replaceAll('"', '""')}"`
    case "mysql":
      return `\`${name.replaceAll("`", "``")}\``
    case "mssql":
      return `[${name.replaceAll("]", "]]")}]`
  }
}

export function quoteTableRef(
  name: string,
  dialect: SQLDialect,
  schema?: string,
  catalog?: string,
): string {
  if (catalog !== undefined) {
    if (dialect === "mssql") {
      return `${quoteIdentifier(catalog, dialect)}.${quoteIdentifier(schema || "dbo", dialect)}.${quoteIdentifier(name, dialect)}`
    }
    if (dialect === "mysql" && !schema) {
      return `${quoteIdentifier(catalog, dialect)}.${quoteIdentifier(name, dialect)}`
    }
    throw unsupportedForm(
      dialect,
      dialect === "mysql"
        ? "a catalog together with a schema (MySQL has two name parts)"
        : "a table in another database (catalog)",
      schema ? ["mssql"] : ["mysql", "mariadb", "mssql"],
    )
  }
  if (schema) {
    return `${quoteIdentifier(schema, dialect)}.${quoteIdentifier(name, dialect)}`
  }
  return quoteIdentifier(name, dialect)
}
