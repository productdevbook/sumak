import type { TableRefNode } from "../ast/nodes.ts"
import { InvalidArgumentError } from "../errors.ts"
import { quote } from "./quote.ts"

/**
 * Parse a table identifier that may contain a schema prefix into a
 * TableRefNode. Accepts:
 *
 * - `"users"` → `{ name: "users" }`
 * - `"audit.logs"` → `{ name: "logs", schema: "audit" }`
 *
 * Only one level of schema nesting is supported (PostgreSQL + MySQL
 * `database.table`). Identifiers are not unquoted — if a literal dot
 * appears in a table name, pass a pre-built `TableRefNode` directly
 * instead of the dotted-string shortcut.
 */
export function parseTableRef(identifier: string, alias?: string): TableRefNode {
  // Quoted identifiers (`"foo"`, `` `foo` ``, `[foo]`) need dialect-aware
  // parsing to decide whether a dot is a separator or a literal. We don't
  // have dialect context at this layer, so reject rather than silently
  // mis-split: `parseTableRef('"my.table"')` used to become
  // `{ schema: '"my', name: 'table"' }`. Users who need literal dots or
  // reserved keywords in identifiers should pass a pre-built TableRefNode.
  if (identifier.includes('"') || identifier.includes("`") || identifier.includes("[")) {
    throw new InvalidArgumentError(
      `parseTableRef(${quote(identifier)}) — quoted identifiers are not supported here. ` +
        "Pass a pre-built TableRefNode ({ type: 'table_ref', name, schema? }) directly.",
    )
  }
  const dotIndex = identifier.indexOf(".")
  if (dotIndex < 0) {
    return { type: "table_ref", name: identifier, alias }
  }
  const schema = identifier.slice(0, dotIndex)
  const name = identifier.slice(dotIndex + 1)
  // Multi-dot identifiers (e.g. "a.b.c") are ambiguous at this level;
  // treat the whole thing as a single flat name and let the user pass a
  // pre-built TableRefNode if they really need three-level qualification.
  if (name.includes(".")) {
    return { type: "table_ref", name: identifier, alias }
  }
  // Empty parts (leading or trailing dot, or ".") are programmer errors
  // that would otherwise silently produce broken SQL like `"users."`.
  if (schema.length === 0 || name.length === 0) {
    throw new InvalidArgumentError(
      `Invalid table identifier: ${quote(identifier)} — schema and name must both be non-empty.`,
    )
  }
  return { type: "table_ref", name, schema, alias }
}

/** A table is named in the code; a program that makes names up gets a reference for each call. */
const MOST_REFS = 500
const refs = /* @__PURE__ */ new Map<string, TableRefNode>()

/** `parseTableRef`, frozen; a table without an alias has one reference for every statement. */
export function tableRefOf(identifier: string, alias?: string): TableRefNode {
  const known = alias === undefined ? refs.get(identifier) : undefined
  if (known !== undefined) return known
  const ref = Object.freeze(parseTableRef(identifier, alias))
  if (alias === undefined && refs.size < MOST_REFS) refs.set(identifier, ref)
  return ref
}
