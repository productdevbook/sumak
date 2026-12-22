import type { AlterSequenceNode, CreateSequenceNode, DropSequenceNode } from "../ast/ddl-nodes.ts"
import { assertFeature, unsupportedForm, unsupportedFeature } from "../dialect/features.ts"
import { versionAtLeast } from "../dialect/version.ts"
import { InvalidDdlError } from "../errors.ts"
import { quoteIdentifier, quoteTableRef } from "../utils/identifier.ts"
import { validateDataType } from "../utils/security.ts"
import type { DDLPrinter } from "./ddl.ts"

/**
 * Emit `CREATE SEQUENCE [IF NOT EXISTS] <name>
 *   [AS <type>] [INCREMENT BY n] [MINVALUE n | NO MINVALUE]
 *   [MAXVALUE n | NO MAXVALUE] [START WITH n] [CACHE n]
 *   [CYCLE | NO CYCLE] [OWNED BY t.c | NONE]`.
 *
 * The engines diverge on:
 *  - `IF NOT EXISTS` — PG and MariaDB; MSSQL has no first-class form.
 *  - `AS <type>` — PG and MSSQL; MariaDB from 11.5.
 *  - `NO CYCLE` — one word on MariaDB.
 *  - `OWNED BY` — PG only.
 *  - Negative `start` / bounds — all accept (PG requires they sit in
 *    the data-type range; we don't gate that ahead of time).
 *
 * Identifier handling: the data type and identifier slots are
 * validated through `validateDataType` / `quoteIdentifier`. The
 * numeric slots are formatted via `String(n)` after a finite-integer
 * check (a non-integer would be a Number cast to int by the engine
 * and silently round, which is worse than a clear error).
 *
 * @internal
 */
export function printCreateSequence(printer: DDLPrinter, node: CreateSequenceNode): string {
  assertFeature(printer.info, "SEQUENCES")
  if (node.ifNotExists && printer.dialect === "mssql") {
    throw unsupportedForm(
      printer.info,
      "CREATE SEQUENCE IF NOT EXISTS — wrap in IF NOT EXISTS(SELECT * FROM sys.sequences WHERE name = '…') BEGIN … END",
      ["pg", "mariadb"],
    )
  }
  if (node.dataType !== undefined && !hasSequenceType(printer)) {
    throw unsupportedForm(printer.info, "CREATE SEQUENCE … AS <type> before MariaDB 11.5", [
      "pg",
      "mssql",
    ])
  }
  guardSequenceOwner(printer, "CREATE", node.ownedBy)

  const parts: string[] = ["CREATE SEQUENCE"]
  if (node.ifNotExists) parts.push("IF NOT EXISTS")
  parts.push(printer.qualifiedName(node.name, node.schema), ...sequenceOptions(printer, node))
  return parts.join(" ")
}

/**
 * `DROP SEQUENCE [IF EXISTS] <name> [CASCADE]`. PG accepts CASCADE;
 * MSSQL and MariaDB reject it (sequences aren't part of the
 * referential graph the way tables are), so the printer refuses if
 * set on those dialects.
 *
 * @internal
 */
export function printDropSequence(printer: DDLPrinter, node: DropSequenceNode): string {
  assertFeature(printer.info, "SEQUENCES")
  const parts: string[] = ["DROP SEQUENCE"]
  if (node.ifExists) parts.push("IF EXISTS")
  parts.push(printer.qualifiedName(node.name, node.schema))
  if (node.cascade) {
    if (printer.dialect !== "pg") {
      throw unsupportedFeature(printer.info, "CASCADE_DROP", "DROP SEQUENCE ... CASCADE")
    }
    parts.push("CASCADE")
  }
  return parts.join(" ")
}

/**
 * Emit `ALTER SEQUENCE [IF EXISTS] <name>
 *   [AS <type>] [INCREMENT BY n] [MINVALUE n | NO MINVALUE]
 *   [MAXVALUE n | NO MAXVALUE] [START WITH n] [RESTART [WITH n]]
 *   [CACHE n | NO CACHE] [CYCLE | NO CYCLE] [OWNED BY t.c | NONE]`.
 *
 * Dialect divergence handled here:
 *
 *  - `IF EXISTS` — PG and MariaDB. MSSQL has no first-class form on
 *    `ALTER SEQUENCE`; refuse with the same wrapper hint we use for
 *    `CREATE SEQUENCE`.
 *  - `AS <type>` — PG only on this statement.
 *  - `START WITH <n>` — PG and MariaDB. MSSQL has no `START WITH`
 *    clause on `ALTER SEQUENCE` (use the CREATE-time setting, or
 *    `RESTART WITH` for value changes).
 *  - `OWNED BY` — PG only.
 *  - `NO CACHE` — MSSQL and MariaDB. PG has no `NO CACHE` keyword on
 *    ALTER; pass `CACHE 1` (the implicit minimum) instead.
 *
 * If no option is set, the statement is meaningless — `ALTER
 * SEQUENCE <name>` with no clauses is a parse error. Refuse early so
 * the caller sees a clear builder-side error rather than a cryptic
 * database error.
 *
 * @internal
 */
export function printAlterSequence(printer: DDLPrinter, node: AlterSequenceNode): string {
  assertFeature(printer.info, "SEQUENCES")

  if (printer.dialect === "mssql") {
    if (node.ifExists) {
      throw unsupportedForm(
        printer.info,
        "ALTER SEQUENCE IF EXISTS — wrap in IF EXISTS(SELECT * FROM sys.sequences WHERE name = '…') BEGIN … END",
        ["pg", "mariadb"],
      )
    }
    if (node.start !== undefined) {
      throw unsupportedForm(
        printer.info,
        "ALTER SEQUENCE … START WITH (use .restartWith(n) to reset the current value, or set START WITH at CREATE time)",
        ["pg", "mariadb"],
      )
    }
  }
  if (node.dataType !== undefined && printer.dialect !== "pg") {
    throw unsupportedForm(
      printer.info,
      "ALTER SEQUENCE … AS <type> (drop and recreate the sequence)",
      ["pg"],
    )
  }
  guardSequenceOwner(printer, "ALTER", node.ownedBy)
  if (node.cache === null && printer.dialect === "pg") {
    throw unsupportedForm(printer.info, "ALTER SEQUENCE … NO CACHE (use .cache(1) instead)", [
      "mssql",
      "mariadb",
    ])
  }

  // Reject the all-defaults form early — every engine rejects an
  // empty option list at parse, and a clearer error helps the caller
  // notice a no-op builder chain.
  if (!hasAnyAlterSequenceOption(node)) {
    throw new InvalidDdlError(
      "ALTER SEQUENCE requires at least one option — set increment / restart / cache / cycle / etc. before compiling.",
    )
  }

  const parts: string[] = ["ALTER SEQUENCE"]
  if (node.ifExists) parts.push("IF EXISTS")
  parts.push(printer.qualifiedName(node.name, node.schema), ...sequenceOptions(printer, node))
  return parts.join(" ")
}

function hasSequenceType(printer: DDLPrinter): boolean {
  return (
    typeof printer.info === "string" ||
    printer.info.engine !== "mariadb" ||
    versionAtLeast(printer.info.version, "11.5")
  )
}

function guardSequenceOwner(
  printer: DDLPrinter,
  verb: "CREATE" | "ALTER",
  ownedBy: CreateSequenceNode["ownedBy"],
): void {
  if (ownedBy === undefined || printer.dialect === "pg") return
  throw unsupportedForm(
    printer.info,
    `${verb} SEQUENCE … OWNED BY (the sequence is not dropped with its column)`,
    ["pg"],
  )
}

/** The option list of CREATE and ALTER SEQUENCE, in the order every engine accepts. */
function sequenceOptions(
  printer: DDLPrinter,
  node: CreateSequenceNode | AlterSequenceNode,
): string[] {
  const parts: string[] = []

  if (node.dataType !== undefined) {
    // Re-use the existing validator — `AS bigint` follows the same
    // grammar as a column data type. Refusing anything outside the
    // SAFE_DATA_TYPE_RE here blocks attacker-built ASTs from smuggling
    // extra DDL through the unquoted-type slot.
    validateDataType(node.dataType)
    parts.push("AS", node.dataType)
  }

  if (node.increment !== undefined) {
    assertFiniteInteger("increment", node.increment)
    parts.push("INCREMENT BY", String(node.increment))
  }

  if (node.minValue === null) {
    parts.push("NO MINVALUE")
  } else if (node.minValue !== undefined) {
    assertFiniteInteger("minValue", node.minValue)
    parts.push("MINVALUE", String(node.minValue))
  }

  if (node.maxValue === null) {
    parts.push("NO MAXVALUE")
  } else if (node.maxValue !== undefined) {
    assertFiniteInteger("maxValue", node.maxValue)
    parts.push("MAXVALUE", String(node.maxValue))
  }

  if (node.start !== undefined) {
    assertFiniteInteger("start", node.start)
    parts.push("START WITH", String(node.start))
  }

  if (node.type === "alter_sequence" && node.restart !== undefined) {
    if (node.restart === true) {
      parts.push("RESTART")
    } else {
      assertFiniteInteger("restart", node.restart.value)
      parts.push("RESTART WITH", String(node.restart.value))
    }
  }

  if (node.cache === null) {
    parts.push(printer.isMariadb() ? "NOCACHE" : "NO CACHE")
  } else if (node.cache !== undefined) {
    assertFiniteInteger("cache", node.cache)
    parts.push("CACHE", String(node.cache))
  }

  if (node.cycle === true) parts.push("CYCLE")
  else if (node.cycle === false) parts.push(printer.isMariadb() ? "NOCYCLE" : "NO CYCLE")

  if (node.ownedBy !== undefined) {
    if (node.ownedBy === "NONE") {
      parts.push("OWNED BY NONE")
    } else {
      parts.push(
        "OWNED BY",
        `${quoteTableRef(node.ownedBy.table, printer.dialect, node.ownedBy.schema)}.${quoteIdentifier(node.ownedBy.column, printer.dialect)}`,
      )
    }
  }

  return parts
}

/**
 * Does the {@link AlterSequenceNode} carry at least one effective
 * option? Used to refuse the bare `ALTER SEQUENCE <name>` form,
 * which every engine rejects at parse.
 */
function hasAnyAlterSequenceOption(node: AlterSequenceNode): boolean {
  return (
    node.dataType !== undefined ||
    node.increment !== undefined ||
    node.minValue !== undefined ||
    node.maxValue !== undefined ||
    node.start !== undefined ||
    node.restart !== undefined ||
    node.cache !== undefined ||
    node.cycle !== undefined ||
    node.ownedBy !== undefined
  )
}

/**
 * Reject non-finite / non-integer numeric values in sequence DDL.
 * The numbers go into the SQL text verbatim (no parameter binding —
 * DDL doesn't bind), so silently rounding a `1.5` to `1` would
 * mask a builder-side bug; failing fast points the caller at the
 * offending call site.
 */
function assertFiniteInteger(field: string, value: number): void {
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new InvalidDdlError(`SEQUENCE: ${field} must be a finite integer, got ${String(value)}.`)
  }
}
