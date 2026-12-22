import type { AlterPolicyNode, CreatePolicyNode, DropPolicyNode } from "../ast/ddl-nodes.ts"
import { assertFeature } from "../dialect/features.ts"
import { InvalidDdlError } from "../errors.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import type { DDLPrinter } from "./ddl.ts"

/**
 * Emit `CREATE POLICY <name> ON <table>
 *   [AS PERMISSIVE | RESTRICTIVE]
 *   [FOR { ALL | SELECT | INSERT | UPDATE | DELETE }]
 *   [TO role [, ...]]
 *   [USING (<expr>)]
 *   [WITH CHECK (<expr>)]`.
 *
 * PG only — refuses on every non-PG dialect via the
 * `ROW_LEVEL_SECURITY` feature gate.
 *
 * Mutually-exclusive flags:
 *
 *  - `permissive` + `restrictive` — set only one; PG accepts at most
 *    one `AS …` token. We refuse early when both are true.
 *
 * `forCommand` is type-restricted to the five PG keywords; the
 * `default` arm guards against hand-crafted ASTs that try to smuggle
 * other tokens through. Roles list passes through `quoteIdentifier`
 * except for the three reserved tokens `PUBLIC` / `CURRENT_USER` /
 * `SESSION_USER`, which PG accepts as bare keywords.
 *
 * @internal
 */
export function printCreatePolicy(printer: DDLPrinter, node: CreatePolicyNode): string {
  assertFeature(printer.info, "ROW_LEVEL_SECURITY")
  if (node.permissive && node.restrictive) {
    throw new InvalidDdlError(
      "CREATE POLICY: permissive and restrictive are mutually exclusive — set only one.",
    )
  }
  if (!node.table) {
    throw new InvalidDdlError(
      `CREATE POLICY "${node.name}" requires a target table — call .on(table) before compiling.`,
    )
  }

  const parts: string[] = [
    "CREATE POLICY",
    quoteIdentifier(node.name, printer.dialect),
    "ON",
    printer.qualifiedName(node.table, node.schema),
  ]

  if (node.restrictive) parts.push("AS RESTRICTIVE")
  else if (node.permissive) parts.push("AS PERMISSIVE")

  if (node.forCommand !== undefined) {
    switch (node.forCommand) {
      case "ALL":
      case "SELECT":
      case "INSERT":
      case "UPDATE":
      case "DELETE":
        parts.push("FOR", node.forCommand)
        break
      default:
        throw new InvalidDdlError(
          `CREATE POLICY: forCommand must be one of ALL / SELECT / INSERT / UPDATE / DELETE — got "${String(
            (node as { forCommand: string }).forCommand,
          )}".`,
        )
    }
  }

  if (node.roles && node.roles.length > 0) {
    const rendered = node.roles.map((r) => renderPolicyRole(printer, r))
    parts.push("TO", rendered.join(", "))
  }

  if (node.using !== undefined) {
    parts.push("USING", `(${printer.printExpr(node.using)})`)
  }

  if (node.withCheck !== undefined) {
    parts.push("WITH CHECK", `(${printer.printExpr(node.withCheck)})`)
  }

  return parts.join(" ")
}

/**
 * Emit `DROP POLICY [IF EXISTS] <name> ON <table> [CASCADE]`. PG
 * only.
 *
 * @internal
 */
export function printDropPolicy(printer: DDLPrinter, node: DropPolicyNode): string {
  assertFeature(printer.info, "ROW_LEVEL_SECURITY")
  if (!node.table) {
    throw new InvalidDdlError(
      `DROP POLICY "${node.name}" requires a target table — call .on(table) before compiling.`,
    )
  }

  const parts: string[] = ["DROP POLICY"]
  if (node.ifExists) parts.push("IF EXISTS")
  parts.push(quoteIdentifier(node.name, printer.dialect))
  parts.push("ON", printer.qualifiedName(node.table, node.schema))
  if (node.cascade) parts.push("CASCADE")
  return parts.join(" ")
}

/**
 * Emit `ALTER POLICY <name> ON <table>` in either of its two forms:
 *
 *  - Rename: `ALTER POLICY <name> ON <table> RENAME TO <new>`.
 *  - Modify: `ALTER POLICY <name> ON <table>
 *    [TO role[, ...]] [USING (<expr>)] [WITH CHECK (<expr>)]`.
 *
 * The two forms are mutually exclusive — PG itself refuses any
 * modify-clause alongside `RENAME TO`. The printer refuses at print
 * time so a hand-rolled AST can't slip past the builder. PG also
 * requires at least one alterable clause; the printer surfaces a
 * clearer error than PG's "syntax error" when none is set.
 *
 * @internal
 */
export function printAlterPolicy(printer: DDLPrinter, node: AlterPolicyNode): string {
  assertFeature(printer.info, "ROW_LEVEL_SECURITY")
  if (!node.table) {
    throw new InvalidDdlError(
      `ALTER POLICY "${node.name}" requires a target table — call .on(table) before compiling.`,
    )
  }
  const hasRename = node.renameTo !== undefined
  const hasRoles = node.roles !== undefined
  const hasUsing = node.using !== undefined
  const hasWithCheck = node.withCheck !== undefined
  const hasModify = hasRoles || hasUsing || hasWithCheck
  if (hasRename && hasModify) {
    throw new InvalidDdlError(
      `ALTER POLICY "${node.name}": RENAME TO and the modify-form clauses ` +
        `(TO / USING / WITH CHECK) are mutually exclusive — set only one form per statement.`,
    )
  }
  if (!hasRename && !hasModify) {
    throw new InvalidDdlError(
      `ALTER POLICY "${node.name}" requires at least one clause — ` +
        `set .renameTo(...), .to(...), .using(...), or .withCheck(...).`,
    )
  }

  const parts: string[] = [
    "ALTER POLICY",
    quoteIdentifier(node.name, printer.dialect),
    "ON",
    printer.qualifiedName(node.table, node.schema),
  ]

  if (hasRename) {
    parts.push("RENAME TO", quoteIdentifier(node.renameTo!, printer.dialect))
    return parts.join(" ")
  }

  if (hasRoles) {
    // Empty array is a builder-side mistake — PG would emit `TO`
    // without role names and reject the statement.
    if (node.roles!.length === 0) {
      throw new InvalidDdlError(
        `ALTER POLICY "${node.name}": .to(...) requires at least one role name — ` +
          `pass undefined (skip the call) to leave roles unchanged.`,
      )
    }
    const rendered = node.roles!.map((r) => renderPolicyRole(printer, r))
    parts.push("TO", rendered.join(", "))
  }

  if (hasUsing) {
    parts.push("USING", `(${printer.printExpr(node.using!)})`)
  }

  if (hasWithCheck) {
    parts.push("WITH CHECK", `(${printer.printExpr(node.withCheck!)})`)
  }

  return parts.join(" ")
}

/**
 * Render a single entry in a CREATE POLICY `TO` list. The three
 * reserved keywords `PUBLIC` / `CURRENT_USER` / `SESSION_USER` pass
 * through verbatim (uppercased for stable output); anything else is
 * treated as a role identifier and quoted accordingly.
 */
function renderPolicyRole(printer: DDLPrinter, role: string): string {
  const upper = role.toUpperCase()
  if (upper === "PUBLIC" || upper === "CURRENT_USER" || upper === "SESSION_USER") {
    return upper
  }
  return quoteIdentifier(role, printer.dialect)
}
