import type {
  AlterTableAction,
  Deferrable,
  ExcludeConstraintNode,
  ForeignKeyConstraintNode,
  TableConstraintNode,
  UniqueConstraintNode,
} from "../ast/ddl-nodes.ts"
import type { ExpressionNode } from "../ast/nodes.ts"
import { oneOfExpression } from "../printer/ddl-types.ts"
import type { ColumnDef } from "../schema/column.ts"
import { splitTableKey } from "../schema/table-key.ts"
import {
  normalizeExcludeDef,
  normalizeKeyDef,
  normalizeUniqueDef,
  resolveCheckExpression,
} from "../schema/table.ts"
import type {
  CheckDef,
  ExcludeDef,
  ForeignKeyDef,
  NormalizedTable,
  PrimaryKeyDef,
  TableConstraints,
  UniqueDef,
} from "../schema/table.ts"
import type { SQLDialect } from "../types.ts"
import { columnConstraintName } from "../utils/constraint-name.ts"
import { deferrableClause } from "../utils/deferrable.ts"

/**
 * Lower a public {@link TableConstraints} value into the array of AST
 * constraint nodes that `CreateTableNode.constraints` and
 * `AlterTableAction.add_constraint` speak. Kept as a pure function so
 * both the "create a fresh table" and "alter a shared table" paths
 * share one rendering.
 */
export function materializeConstraints(
  constraints: TableConstraints | undefined,
): TableConstraintNode[] {
  if (!constraints) return []
  const out: TableConstraintNode[] = []
  const push = (def: object, node: TableConstraintNode): void => {
    if (liveDefs.has(def)) liveNodes.add(node)
    out.push(node)
  }
  if (constraints.primaryKey !== undefined) {
    push(constraints.primaryKey, materializePrimaryKey(constraints.primaryKey))
  }
  for (const u of constraints.uniques ?? []) push(u, materializeUnique(u))
  for (const c of constraints.checks ?? []) push(c, materializeCheck(c))
  for (const fk of constraints.foreignKeys ?? []) push(fk, materializeForeignKey(fk))
  for (const ex of constraints.excludes ?? []) push(ex, materializeExclude(ex))
  return out
}

export const liveDefs = new WeakSet<object>()
const liveNodes = new WeakSet<object>()

/**
 * Tag a constraint or index definition as read back from a live database. Same-named
 * constraints and indexes are otherwise taken to be the same thing; a tagged one is not equal
 * to the schema's, so the diff drops it and adds the schema's.
 */
export function markLive<T extends object>(def: T): T {
  liveDefs.add(def)
  return def
}

export const isMarkedLive = (def: object): boolean => liveDefs.has(def)

function materializePrimaryKey(def: PrimaryKeyDef): TableConstraintNode {
  const { name, columns } = normalizeKeyDef(def)
  return name === undefined
    ? { type: "pk_constraint", columns }
    : { type: "pk_constraint", name, columns }
}

function materializeUnique(def: UniqueDef): TableConstraintNode {
  const { name, columns, nullsNotDistinct, deferrable } = normalizeUniqueDef(def)
  const out: UniqueConstraintNode = { type: "unique_constraint", columns }
  if (name !== undefined) out.name = name
  if (nullsNotDistinct) out.nullsNotDistinct = true
  if (deferrable !== undefined) out.deferrable = deferrable
  return out
}

function materializeCheck(def: CheckDef): TableConstraintNode {
  const resolved = resolveCheckExpression(def.expression)
  const expression = resolved.node ?? ({ type: "raw", sql: resolved.sql, params: [] } as const)
  return def.name === undefined
    ? { type: "check_constraint", expression }
    : { type: "check_constraint", name: def.name, expression }
}

function materializeForeignKey(def: ForeignKeyDef): TableConstraintNode {
  const target = splitTableKey(def.references.table)
  const references = {
    table: target.name,
    ...(target.schema === undefined ? {} : { schema: target.schema }),
    columns: [...def.references.columns],
    onDelete: def.onDelete,
    onUpdate: def.onUpdate,
  }
  const base = {
    type: "fk_constraint" as const,
    columns: [...def.columns],
    references,
    ...(def.deferrable === undefined ? {} : { deferrable: def.deferrable }),
  }
  return def.name === undefined ? base : { ...base, name: def.name }
}

/**
 * Lower an {@link ExcludeDef} to an {@link ExcludeConstraintNode}.
 * Each element's `expr` is resolved to an {@link ExpressionNode} —
 * bare column names lower to a `column_ref`; pre-built sumak
 * `Expression<T>` values keep their AST node verbatim so the printer's
 * dialect-aware quoting still applies. Method and where clauses are
 * carried through unchanged.
 */
function materializeExclude(def: ExcludeDef): ExcludeConstraintNode {
  const norm = normalizeExcludeDef(def)
  const elements = norm.elements.map((e) => {
    const expr: ExpressionNode =
      typeof e.expr === "string"
        ? { type: "column_ref", column: e.expr }
        : (e.expr as unknown as { node: ExpressionNode }).node
    return { expr, operator: e.operator }
  })
  const out: ExcludeConstraintNode = { type: "exclude_constraint", elements }
  if (norm.name !== undefined) out.name = norm.name
  if (norm.method !== undefined) out.method = norm.method
  if (norm.where !== undefined) {
    const resolved = resolveCheckExpression(norm.where)
    out.where = resolved.node ?? { type: "raw", sql: resolved.sql, params: [] }
  }
  return out
}

/**
 * Deep-compare two constraint sets and split the delta into "to drop"
 * and "to add". We key each constraint by a canonical signature; any
 * rename, column-set edit, or CHECK body change manifests as
 * drop-by-name + add-with-new-signature.
 */
export function diffConstraints(
  before: TableConstraints | undefined,
  after: TableConstraints | undefined,
  beforeDerived: readonly TableConstraintNode[] = [],
  afterDerived: readonly TableConstraintNode[] = [],
  dialect?: SQLDialect,
): {
  dropped: TableConstraintNode[]
  addedConstraints: TableConstraintNode[]
  /** The foreign keys that differ only in when they are checked, which PostgreSQL changes in place. */
  deferrals: AlterTableAction[]
} {
  const beforeNodes = [...materializeConstraints(before), ...beforeDerived]
  const afterNodes = [...materializeConstraints(after), ...afterDerived]
  const beforeMap = new Map(beforeNodes.map((n) => [signConstraint(n), n]))
  const afterMap = new Map(afterNodes.map((n) => [signConstraint(n), n]))

  const dropped: TableConstraintNode[] = []
  const addedConstraints: TableConstraintNode[] = []
  for (const [sig, node] of beforeMap) {
    if (!afterMap.has(sig)) dropped.push(node)
  }
  for (const [sig, node] of afterMap) {
    if (!beforeMap.has(sig)) addedConstraints.push(node)
  }
  for (const d of dropped.slice()) {
    if (liveNodes.has(d)) continue
    const at = addedConstraints.findIndex(
      (a) =>
        !liveNodes.has(a) &&
        (derivedNodes.has(d) || derivedNodes.has(a)) &&
        (d.name === a.name || !(namedByColumn.has(d) || namedByColumn.has(a))) &&
        signConstraintBody(a, true) === signConstraintBody(d, true),
    )
    if (at === -1) continue
    addedConstraints.splice(at, 1)
    dropped.splice(dropped.indexOf(d), 1)
  }
  const deferrals: AlterTableAction[] = []
  if (dialect !== undefined && dialect !== "pg") return { dropped, addedConstraints, deferrals }
  for (const d of dropped.slice()) {
    if (d.type !== "fk_constraint" || d.name === undefined || liveNodes.has(d)) continue
    const body = signConstraintBody({ ...d, deferrable: false }, true)
    const at = addedConstraints.findIndex(
      (a) =>
        a.type === "fk_constraint" &&
        (a.name === undefined || a.name === d.name || derivedNodes.has(d) || derivedNodes.has(a)) &&
        signConstraintBody({ ...a, deferrable: false }, true) === body,
    )
    if (at === -1) continue
    const [next] = addedConstraints.splice(at, 1) as [ForeignKeyConstraintNode]
    dropped.splice(dropped.indexOf(d), 1)
    const deferrable: Deferrable = next.deferrable ?? false
    deferrals.push({ kind: "alter_constraint", name: d.name, deferrable })
  }
  return { dropped, addedConstraints, deferrals }
}

export const derivedNodes = new WeakSet<object>()

/** The CHECKs a column gives a name of its own: another name is another constraint. */
const namedByColumn = new WeakSet<object>()

export const oneOfNodes = new WeakSet<object>()

/** The values a column's CHECK holds it to on this dialect; MySQL has an ENUM, and PostgreSQL a named type for a `namedEnum`. */
function listedValues(
  def: ColumnDef,
  dialect: SQLDialect | undefined,
): readonly string[] | undefined {
  if (def.oneOf === undefined || dialect === "mysql") return undefined
  if (def.enumName !== undefined && (dialect === undefined || dialect === "pg")) return undefined
  return def.oneOf
}

/**
 * The constraints a column's own `.unique()`, `.check()` and `.references()` stand for, named
 * after the table and column unless `.check()` was given a name. A table-level constraint with the
 * same body is the same key.
 */
export function derivedConstraints(
  tableKey: string,
  columns: NormalizedTable["columns"],
  names: readonly string[],
  dialect?: SQLDialect,
): TableConstraintNode[] {
  const table = splitTableKey(tableKey).name
  const out: TableConstraintNode[] = []
  const push = (node: TableConstraintNode): void => {
    derivedNodes.add(node)
    out.push(node)
  }
  for (const column of names) {
    const def = columns[column]?._def
    if (!def) continue
    if (def.isUnique) {
      push({
        type: "unique_constraint",
        name: columnConstraintName(table, column, "unique"),
        columns: [column],
        ...(def.uniqueNullsNotDistinct ? { nullsNotDistinct: true } : {}),
        ...(def.uniqueDeferrable === undefined ? {} : { deferrable: def.uniqueDeferrable }),
      })
    }
    const listed = listedValues(def, dialect)
    if (listed !== undefined) {
      const node: TableConstraintNode = {
        type: "check_constraint",
        name: columnConstraintName(table, column, "check"),
        expression: oneOfExpression(column, listed),
      }
      oneOfNodes.add(node)
      push(node)
    }
    if (def.check) {
      const node: TableConstraintNode = {
        type: "check_constraint",
        name: def.check.name ?? columnConstraintName(table, column, "check"),
        expression: def.check.node ?? {
          type: "raw",
          sql: def.check.sql,
          params: def.check.params ? [...def.check.params] : [],
        },
      }
      if (def.check.name === undefined) push(node)
      else {
        namedByColumn.add(node)
        out.push(node)
      }
    }
    if (def.references) {
      push({
        type: "fk_constraint",
        name: columnConstraintName(table, column, "foreign_key"),
        columns: [column],
        references: {
          table: splitTableKey(def.references.table).name,
          ...(splitTableKey(def.references.table).schema === undefined
            ? {}
            : { schema: splitTableKey(def.references.table).schema! }),
          columns: [def.references.column],
          ...(def.references.onDelete ? { onDelete: def.references.onDelete } : {}),
          ...(def.references.onUpdate ? { onUpdate: def.references.onUpdate } : {}),
        },
        ...(def.references.deferrable === undefined
          ? {}
          : { deferrable: def.references.deferrable }),
      })
    }
  }
  return out
}

/**
 * Canonical signature used to match constraints across before/after.
 * Named constraints key on the name; unnamed ones key on their body so
 * a noop repeat is not double-counted. CHECK bodies are compared via
 * `JSON.stringify` on the expression node — good enough for diff.
 */
export function signConstraint(node: TableConstraintNode): string {
  const sig = signConstraintBody(node)
  return liveNodes.has(node) ? `${sig}|live` : sig
}

function signConstraintBody(node: TableConstraintNode, ignoreName = false): string {
  if (node.name && !ignoreName && !derivedNodes.has(node)) {
    return `${node.type}:${node.name}|${signConstraintBody(node, true)}`
  }
  switch (node.type) {
    case "pk_constraint":
      return `pk:${node.columns.join(",")}`
    case "unique_constraint":
      return `unique:${node.columns.join(",")}${node.nullsNotDistinct ? "|nnd" : ""}${signDeferral(node)}`
    case "check_constraint":
      return `check:${JSON.stringify(node.expression)}`
    case "fk_constraint":
      return `fk:${node.columns.join(",")}->${node.references.schema === undefined ? "" : `${node.references.schema}.`}${node.references.table}(${node.references.columns.join(",")})|${node.references.onDelete ?? "NO ACTION"}|${node.references.onUpdate ?? "NO ACTION"}${signDeferral(node)}`
    case "exclude_constraint":
      return `exclude:${signExcludeBody(node)}`
  }
}

function signDeferral(node: { readonly deferrable?: Deferrable }): string {
  const clause = deferrableClause(node.deferrable)
  return clause === "" ? "" : `|${clause}`
}

/**
 * Canonical signature for the body of an EXCLUDE constraint —
 * method + each element's expression node + operator + the optional
 * WHERE predicate. Captures everything the DDL printer would observe
 * so changes to any field surface as drop + add through the diff
 * engine.
 */
function signExcludeBody(node: ExcludeConstraintNode): string {
  const method = node.method ?? ""
  const elems = node.elements.map((e) => `${JSON.stringify(e.expr)}@${e.operator}`).join(";")
  const where = node.where === undefined ? "" : JSON.stringify(node.where)
  return `m:${method}|e:${elems}|w:${where}`
}
