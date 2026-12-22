import type {
  AnalyzeNode,
  CopyNode,
  ListenNode,
  LockTableNode,
  NotifyNode,
  ReindexNode,
  UnlistenNode,
  VacuumNode,
} from "../ast/ddl-nodes.ts"
import { assertFeature, unsupportedFeature } from "../dialect/features.ts"
import { InvalidDdlError } from "../errors.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import { quoteStringLiteral, validateFunctionName } from "../utils/security.ts"
import type { DDLPrinter } from "./ddl.ts"

/**
 * Emit `VACUUM [ ( option, option, ... ) ] [ table [, table ...] ]`.
 *
 * PG-only; the printer refuses on MySQL / SQLite / MSSQL via the
 * `VACUUM_STMT` feature gate.
 *
 * Option ordering follows the PG documentation tour for stable
 * serialisation. Each option emits its keyword unconditionally when
 * set true; `truncate` is the only flag where the false form is
 * meaningful (`TRUNCATE FALSE` skips PG's default trailing-page
 * truncate), so the printer emits the explicit value when the slot
 * is set.
 *
 * @internal
 */
export function printVacuum(printer: DDLPrinter, node: VacuumNode): string {
  assertFeature(printer.info, "VACUUM_STMT")
  const options: string[] = []
  if (node.full) options.push("FULL")
  if (node.freeze) options.push("FREEZE")
  if (node.verbose) options.push("VERBOSE")
  if (node.analyze) options.push("ANALYZE")
  if (node.skipLocked) options.push("SKIP_LOCKED")
  // `truncate` field controls both directions. PG's default is
  // `TRUNCATE TRUE`; we only emit when the slot is set.
  if (node.truncate !== undefined) {
    options.push(node.truncate ? "TRUNCATE" : "TRUNCATE FALSE")
  }
  const parts: string[] = ["VACUUM"]
  if (options.length > 0) parts.push(`(${options.join(", ")})`)
  if (node.tables && node.tables.length > 0) {
    parts.push(node.tables.map((t) => quoteIdentifier(t, printer.dialect)).join(", "))
  }
  return parts.join(" ")
}

/**
 * Emit `ANALYZE [ ( option, option, ... ) ] [ table [, table ...] ]`.
 *
 * PG-only under this exact grammar; the printer refuses on MySQL /
 * SQLite / MSSQL.
 *
 * @internal
 */
export function printAnalyze(printer: DDLPrinter, node: AnalyzeNode): string {
  assertFeature(printer.info, "ANALYZE_STMT")
  const options: string[] = []
  if (node.verbose) options.push("VERBOSE")
  if (node.skipLocked) options.push("SKIP_LOCKED")
  const parts: string[] = ["ANALYZE"]
  if (options.length > 0) parts.push(`(${options.join(", ")})`)
  if (node.tables && node.tables.length > 0) {
    parts.push(node.tables.map((t) => quoteIdentifier(t, printer.dialect)).join(", "))
  }
  return parts.join(" ")
}

/**
 * Emit `REINDEX [ ( VERBOSE ) ] { INDEX | TABLE | SCHEMA | DATABASE
 * | SYSTEM } [CONCURRENTLY] <name>`.
 *
 * PG-only. The grammar puts the option list (just `VERBOSE` in the
 * supported first cut) *before* the target keyword and the
 * `CONCURRENTLY` flag goes *after* the target keyword but *before*
 * the name.
 *
 * `target` is type-restricted to the five PG keywords; the printer
 * still routes through a final switch to surface a clearer error if
 * an attacker-crafted AST passes anything else through. `name` is
 * quoted via `quoteIdentifier` so reserved words, mixed case, and
 * Unicode all survive verbatim.
 *
 * @internal
 */
export function printReindex(printer: DDLPrinter, node: ReindexNode): string {
  assertFeature(printer.info, "REINDEX_STMT")
  // Defensive — the AST type narrows this, but a hand-built node
  // could smuggle in anything via `as unknown`. Surface a clear
  // error rather than emit a string PG will silently misinterpret.
  switch (node.target) {
    case "INDEX":
    case "TABLE":
    case "SCHEMA":
    case "DATABASE":
    case "SYSTEM":
      break
    default:
      throw new InvalidDdlError(
        `REINDEX: target must be one of INDEX / TABLE / SCHEMA / DATABASE / SYSTEM — got "${String(
          (node as { target: string }).target,
        )}".`,
      )
  }
  const parts: string[] = ["REINDEX"]
  if (node.verbose) parts.push("(VERBOSE)")
  parts.push(node.target)
  if (node.concurrently) parts.push("CONCURRENTLY")
  parts.push(quoteIdentifier(node.name, printer.dialect))
  return parts.join(" ")
}

/**
 * Emit `LOCK TABLE [ONLY] <name> [, ...] [IN <mode> MODE] [NOWAIT]`.
 *
 * PG-only — refuses on MySQL / SQLite / MSSQL via the
 * `LOCK_TABLE_STMT` feature gate (MySQL's `LOCK TABLES` is a
 * different statement entirely; MSSQL uses table hints; SQLite has
 * no equivalent).
 *
 * Defensive guards beyond the type system:
 *
 *  - `tables` must be non-empty. The builder constructor seeds at
 *    least one name, but a hand-rolled AST could land here.
 *  - `mode` is type-restricted to the eight PG keywords; the switch
 *    surface guards against `as unknown` smuggling other tokens
 *    into the unquoted SQL slot.
 *
 * The emitted shape always uses the `LOCK TABLE` long form rather
 * than the `LOCK` short form — both are valid PG, but `LOCK TABLE`
 * reads cleaner in audit trails and matches what `pg_dump` emits.
 *
 * @internal
 */
export function printLockTable(printer: DDLPrinter, node: LockTableNode): string {
  assertFeature(printer.info, "LOCK_TABLE_STMT")
  if (node.tables.length === 0) {
    throw new InvalidDdlError("LOCK TABLE requires at least one table name.")
  }
  if (node.mode !== undefined) {
    switch (node.mode) {
      case "ACCESS SHARE":
      case "ROW SHARE":
      case "ROW EXCLUSIVE":
      case "SHARE UPDATE EXCLUSIVE":
      case "SHARE":
      case "SHARE ROW EXCLUSIVE":
      case "EXCLUSIVE":
      case "ACCESS EXCLUSIVE":
        break
      default:
        throw new InvalidDdlError(
          `LOCK TABLE: mode must be one of ACCESS SHARE / ROW SHARE / ROW EXCLUSIVE / SHARE UPDATE EXCLUSIVE / SHARE / SHARE ROW EXCLUSIVE / EXCLUSIVE / ACCESS EXCLUSIVE — got "${String(
            (node as { mode: string }).mode,
          )}".`,
        )
    }
  }
  const parts: string[] = ["LOCK TABLE"]
  if (node.only) parts.push("ONLY")
  parts.push(node.tables.map((t) => quoteIdentifier(t, printer.dialect)).join(", "))
  if (node.mode !== undefined) {
    parts.push("IN", node.mode, "MODE")
  }
  if (node.noWait) parts.push("NOWAIT")
  return parts.join(" ")
}

/**
 * Emit `COPY table [(cols)] FROM STDIN [WITH (...)]` or
 * `COPY { table [(cols)] | (query) } TO STDOUT [WITH (...)]`. PG only —
 * the printer refuses on every non-PG dialect via `COPY_STMT` and
 * surfaces a dialect-native pointer (`LOAD DATA INFILE`, `BULK
 * INSERT`, `.import` / `.export`).
 *
 * Validation:
 *
 *  - `direction === "from"` requires a table and `source === "STDIN"`.
 *    The query form is rejected (PG itself doesn't allow it).
 *  - `direction === "to"` accepts exactly one of `table` / `query`
 *    (mutually exclusive) and requires `source === "STDOUT"`.
 *  - Option strings flow through `quoteStringLiteral` to keep the
 *    `'…'` literal slot tight against injection.
 *
 * Options are emitted in a stable order — `FORMAT, FREEZE, DELIMITER,
 * NULL, HEADER, QUOTE, ESCAPE, ENCODING` — so two builds with the
 * same inputs serialise identically (handy for test snapshots and
 * audit-trail diffs).
 *
 * @internal
 */
export function printCopy(printer: DDLPrinter, node: CopyNode): string {
  if (printer.dialect !== "pg") {
    // Dialect-specific hint at the equivalent surface. The feature
    // gate would phrase this as "COPY is not supported in mysql"
    // which is technically accurate but unhelpful — the engine has
    // an answer to the same question, just under a different name.
    const hint =
      printer.dialect === "mysql"
        ? "use LOAD DATA [LOCAL] INFILE for bulk import / SELECT … INTO OUTFILE for bulk export"
        : printer.dialect === "sqlite"
          ? "use the sqlite3 CLI's .import / .export commands (not SQL)"
          : "use BULK INSERT for bulk import / bcp for bulk export"
    throw unsupportedFeature(printer.info, "COPY_STMT", `COPY (${hint})`)
  }

  if (node.direction !== "from" && node.direction !== "to") {
    throw new InvalidDdlError(
      `COPY: direction must be "from" or "to" — got "${String(
        (node as { direction: string }).direction,
      )}".`,
    )
  }

  // Direction-specific source/destination guards. STDIN/STDOUT are
  // the only legal values; anything else (a hand-rolled AST with a
  // file path or PROGRAM token) bails up front.
  if (node.direction === "from") {
    if (node.source !== "STDIN") {
      throw new InvalidDdlError(
        `COPY FROM: source must be "STDIN" (file paths and PROGRAM are deferred) — got "${String(
          (node as { source: string }).source,
        )}".`,
      )
    }
    if (node.query) {
      throw new InvalidDdlError("COPY FROM does not accept a query — pass a table instead.")
    }
    if (!node.table) {
      throw new InvalidDdlError(
        "COPY FROM requires a table — call copyFrom(table) at the call site.",
      )
    }
  } else {
    if (node.source !== "STDOUT") {
      throw new InvalidDdlError(
        `COPY TO: source must be "STDOUT" (file paths and PROGRAM are deferred) — got "${String(
          (node as { source: string }).source,
        )}".`,
      )
    }
    if (node.table && node.query) {
      throw new InvalidDdlError("COPY TO: table and query are mutually exclusive — set only one.")
    }
    if (!node.table && !node.query) {
      throw new InvalidDdlError(
        "COPY TO requires either a table or a query — call copyTo(table) or .query(select) at the call site.",
      )
    }
    if (node.query && node.table?.columns && node.table.columns.length > 0) {
      // Defensive — `.query()` clears the table side, but a
      // hand-built AST could still set both. PG would reject the
      // statement; surface a clearer message here.
      throw new InvalidDdlError(
        "COPY TO: column list is only valid with the table form, not the query form.",
      )
    }
  }

  const parts: string[] = ["COPY"]

  if (node.direction === "from" || (node.direction === "to" && node.table)) {
    const t = node.table!
    const namePart = quoteIdentifier(t.name, printer.dialect)
    if (t.columns && t.columns.length > 0) {
      const cols = t.columns.map((c) => quoteIdentifier(c, printer.dialect)).join(", ")
      parts.push(`${namePart} (${cols})`)
    } else {
      parts.push(namePart)
    }
  } else {
    // Query form (only valid for COPY TO). Routes through the
    // configured SELECT printer so plugins/hooks/normalize/optimize
    // all apply to the inner query — same model as CREATE VIEW AS
    // SELECT.
    parts.push(`(${printer.renderSelect(node.query!)})`)
  }

  parts.push(node.direction === "from" ? "FROM" : "TO")
  parts.push(node.source)

  if (node.options) {
    const optsSql = formatCopyOptions(printer, node)
    if (optsSql.length > 0) {
      parts.push(`WITH (${optsSql.join(", ")})`)
    }
  }

  return parts.join(" ")
}

/**
 * Render the `WITH ( option [, ...] )` payload for a {@link CopyNode}.
 * Returns the option fragments only (no parens, no `WITH`) so the
 * caller can decide whether to emit the wrapper. Direction-aware:
 * `FREEZE` is `COPY FROM`-only, `HEADER MATCH` is `COPY FROM`-only.
 */
function formatCopyOptions(printer: DDLPrinter, node: CopyNode): string[] {
  const o = node.options!
  const out: string[] = []

  if (o.format !== undefined) {
    switch (o.format) {
      case "TEXT":
      case "CSV":
      case "BINARY":
        // PG accepts the format token bare without quoting; lowercase
        // matches the form PG itself prints in `\copy --help` output
        // and what every COPY example in the docs uses.
        out.push(`FORMAT ${o.format.toLowerCase()}`)
        break
      default:
        throw new InvalidDdlError(
          `COPY: format must be one of TEXT / CSV / BINARY — got "${String(
            (o as { format: string }).format,
          )}".`,
        )
    }
  }

  if (o.freeze) {
    if (node.direction !== "from") {
      throw new InvalidDdlError("COPY: FREEZE is only valid on COPY FROM.")
    }
    out.push("FREEZE")
  }

  if (o.delimiter !== undefined) {
    out.push(`DELIMITER ${quoteStringLiteral(o.delimiter, printer.dialect)}`)
  }

  if (o.nullString !== undefined) {
    out.push(`NULL ${quoteStringLiteral(o.nullString, printer.dialect)}`)
  }

  if (o.header !== undefined) {
    if (o.header === "MATCH") {
      if (node.direction !== "from") {
        throw new InvalidDdlError("COPY: HEADER MATCH is only valid on COPY FROM.")
      }
      out.push("HEADER MATCH")
    } else if (typeof o.header === "boolean") {
      out.push(`HEADER ${o.header ? "true" : "false"}`)
    } else {
      throw new InvalidDdlError(
        `COPY: header must be a boolean or "MATCH" — got "${String(o.header)}".`,
      )
    }
  }

  if (o.quote !== undefined) {
    out.push(`QUOTE ${quoteStringLiteral(o.quote, printer.dialect)}`)
  }

  if (o.escape !== undefined) {
    out.push(`ESCAPE ${quoteStringLiteral(o.escape, printer.dialect)}`)
  }

  if (o.encoding !== undefined) {
    out.push(`ENCODING ${quoteStringLiteral(o.encoding, printer.dialect)}`)
  }

  return out
}

/**
 * Emit `LISTEN <channel>`. PG only; refuses on every other dialect
 * via the `PUBSUB` feature gate. Channel name flows through
 * `validateFunctionName` first (rejecting anything that isn't a plain
 * SQL identifier) and is then quoted via `quoteIdentifier` so mixed
 * case and reserved keywords survive.
 *
 * @internal
 */
export function printListen(printer: DDLPrinter, node: ListenNode): string {
  assertFeature(printer.info, "PUBSUB")
  validateFunctionName(node.channel)
  return `LISTEN ${quoteIdentifier(node.channel, printer.dialect)}`
}

/**
 * Emit `UNLISTEN <channel>` or `UNLISTEN *`. PG only.
 *
 * The wildcard form (`"*"`) drops every current subscription on the
 * session in one statement; everything else is treated as a named
 * channel, gated by `validateFunctionName`, and quoted via
 * `quoteIdentifier`.
 *
 * @internal
 */
export function printUnlisten(printer: DDLPrinter, node: UnlistenNode): string {
  assertFeature(printer.info, "PUBSUB")
  if (node.channel === "*") return "UNLISTEN *"
  validateFunctionName(node.channel)
  return `UNLISTEN ${quoteIdentifier(node.channel, printer.dialect)}`
}

/**
 * Emit `NOTIFY <channel> [, '<payload>']`. PG only.
 *
 * Channel name flows through `validateFunctionName` then
 * `quoteIdentifier`; the optional payload is escaped through
 * `quoteStringLiteral`, like every other string-literal slot in the printer.
 *
 * @internal
 */
export function printNotify(printer: DDLPrinter, node: NotifyNode): string {
  assertFeature(printer.info, "PUBSUB")
  validateFunctionName(node.channel)
  const head = `NOTIFY ${quoteIdentifier(node.channel, printer.dialect)}`
  if (node.payload === undefined) return head
  return `${head}, ${quoteStringLiteral(node.payload, printer.dialect)}`
}
