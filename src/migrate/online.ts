import type {
  AlterTableAction,
  AlterTableNode,
  DDLNode,
  TableConstraintNode,
} from "../ast/ddl-nodes.ts"
import { splitTableKey } from "../schema/table-key.ts"
import type { IndexDef, NormalizedTable } from "../schema/table.ts"
import { notNullCheckName, tableConstraintName } from "../utils/constraint-name.ts"
import { derivedConstraints, materializeConstraints } from "./constraints.ts"
import { dropIndexNode, tableRefOf } from "./diff.ts"
import type { TableDiff } from "./diff.ts"

/** What the schema cannot say about a live PostgreSQL table and a plan has to know. */
export interface PgTableFacts {
  readonly partitioned: boolean
  readonly constraintNames: readonly string[]
  /** Constraints equal to the schema's that are still `NOT VALID`. */
  readonly unvalidated: readonly string[]
  /** Columns that still have the CHECK of a SET NOT NULL that did not finish. */
  readonly notNullChecks: ReadonlySet<string>
}

const facts = new WeakMap<object, PgTableFacts>()
const invalidIndexes = new WeakSet<object>()

/** Attach the facts to a table read from a live database; the column map is what a diff keeps by reference. */
export function notePgTable(table: NormalizedTable, found: PgTableFacts): void {
  facts.set(table.columns, found)
}

/** Tag an index a failed `CREATE INDEX CONCURRENTLY` left behind: writes maintain it, no query uses it. */
export function markInvalidIndex(index: IndexDef): IndexDef {
  invalidIndexes.add(index)
  return index
}

export const isInvalidIndex = (index: IndexDef): boolean => invalidIndexes.has(index)

interface OnlineInput {
  readonly name: string
  readonly before: NormalizedTable
  readonly after: NormalizedTable
  readonly diff: TableDiff
  readonly safe: boolean
  readonly concurrentIndexes: boolean
}

export interface OnlineDiff {
  readonly diff: TableDiff
  /** `VALIDATE CONSTRAINT` steps; they run after everything else, each in a transaction of its own. */
  readonly validate: DDLNode[]
  /** What needs the validated constraints. */
  readonly settle: DDLNode[]
}

/**
 * The steps that change one PostgreSQL table, in the form that lets reads and writes go on:
 * indexes with CONCURRENTLY where asked for, and with `safe` constraints that are added NOT VALID
 * and validated later. Also finishes what a run that stopped half way has left.
 */
export function onlineTable(input: OnlineInput): OnlineDiff {
  const { name, before, after, diff, safe } = input
  const live = facts.get(before.columns)
  const partitioned = live?.partitioned === true || before.partitionBy !== undefined
  const table = tableRefOf(name)
  const base = splitTableKey(name).name
  const alter = (action: AlterTableAction): AlterTableNode => ({
    type: "alter_table",
    table,
    actions: [action],
  })
  const validate: DDLNode[] = []
  const settle: DDLNode[] = []
  const validateLater = (constraint: string): void => {
    validate.push(alter({ kind: "validate_constraint", name: constraint }))
  }
  for (const constraint of live?.unvalidated ?? []) validateLater(constraint)

  const wantsConcurrent = (index: string): boolean =>
    !partitioned &&
    (input.concurrentIndexes ||
      before.indexes?.find((i) => i.name === index)?.concurrently === true ||
      after.indexes?.find((i) => i.name === index)?.concurrently === true ||
      rebuildsInvalid(index))
  const rebuildsInvalid = (index: string): boolean => {
    const was = before.indexes?.find((i) => i.name === index)
    return (
      was !== undefined &&
      invalidIndexes.has(was) &&
      after.indexes?.some((i) => i.name === index) === true
    )
  }
  const online = (node: DDLNode): DDLNode[] => {
    if (node.type !== "create_index" && node.type !== "drop_index") return [node]
    const how = wantsConcurrent(node.name) ? { concurrently: true } : {}
    if (!rebuildsInvalid(node.name)) return [{ ...node, ...how }]
    // The dropped one moves next to the created one, which a plan that skips drops keeps.
    if (node.type === "drop_index") return []
    return [
      { ...dropIndexNode(name, node.name), recreated: true, ...how },
      { ...node, ...how },
    ]
  }

  const unfinished = new Set(live?.notNullChecks ?? [])
  const dropUnfinished = (): DDLNode[] =>
    [...unfinished].map((column) =>
      alter({ kind: "drop_constraint", name: notNullCheckName(base, column), relax: true }),
    )
  if (!safe) {
    return {
      diff: {
        ...diff,
        dropKeys: diff.dropKeys.flatMap(online),
        additive: [...diff.additive.flatMap(online), ...dropUnfinished()],
      },
      validate,
      settle,
    }
  }

  const declared = new Set(
    [
      ...materializeConstraints(before.constraints),
      ...materializeConstraints(after.constraints),
      ...derivedConstraints(name, before.columns, Object.keys(before.columns), "pg"),
    ].flatMap((c) => (c.name === undefined ? [] : [c.name])),
  )
  const nameFor = (c: TableConstraintNode): string =>
    c.type === "fk_constraint"
      ? tableConstraintName(base, c.columns, "foreign_key", taken)
      : tableConstraintName(base, [], "check", taken)
  const taken = new Set([
    ...declared,
    ...(live?.constraintNames ?? []),
    ...derivedConstraints(name, after.columns, Object.keys(after.columns), "pg").flatMap((c) =>
      c.name === undefined ? [] : [c.name],
    ),
  ])

  if (live === undefined) {
    // The database named these itself, by the same rule.
    for (const c of materializeConstraints(before.constraints)) {
      if (c.name === undefined && (c.type === "check_constraint" || c.type === "fk_constraint")) {
        taken.add(nameFor(c))
      }
    }
  }

  const proved = new Set<string>()
  const proveNotNull = (
    action: Extract<AlterTableAction, { kind: "alter_column" }>,
  ): AlterTableAction[] => {
    const { column } = action
    let check = notNullCheckName(base, column)
    const exists = unfinished.delete(column)
    for (let i = 1; !exists && taken.has(check); i++)
      check = notNullCheckName(base, `${column}${i}`)
    taken.add(check)
    proved.add(column)
    validateLater(check)
    // PostgreSQL runs the DROP of one ALTER TABLE before its SET NOT NULL, which would then scan.
    settle.push(
      alter({ ...action, set: { type: "set_not_null", proven: true } }),
      alter({ kind: "drop_constraint", name: check, relax: true }),
    )
    if (exists) return []
    return [
      {
        kind: "add_constraint",
        constraint: {
          type: "check_constraint",
          name: check,
          expression: { type: "is_null", expr: { type: "column_ref", column }, negated: true },
          notValid: true,
        },
      },
    ]
  }

  const safely = (action: AlterTableAction): AlterTableAction[] => {
    if (action.kind === "alter_column" && action.set.type === "set_not_null") {
      return proveNotNull(action)
    }
    if (action.kind === "add_column") return addColumn(action)
    if (action.kind !== "add_constraint") return [action]
    const c = action.constraint
    if (c.type !== "check_constraint" && (c.type !== "fk_constraint" || partitioned)) {
      return [action]
    }
    const constraint = c.name ?? nameFor(c)
    taken.add(constraint)
    validateLater(constraint)
    return [{ kind: "add_constraint", constraint: { ...c, name: constraint, notValid: true } }]
  }

  const addColumn = (
    action: Extract<AlterTableAction, { kind: "add_column" }>,
  ): AlterTableAction[] => {
    const column = { ...action.column }
    const own = derivedConstraints(name, after.columns, [column.name], "pg")
    const free = (kind: "check_constraint" | "fk_constraint"): AlterTableAction[] => {
      const found = own.filter((c) => c.type === kind)
      if (found.length !== 1 || declared.has(found[0]!.name!)) return []
      return [{ kind: "add_constraint", constraint: found[0]! }]
    }
    const checks = free("check_constraint")
    if (checks.length > 0) {
      delete column.check
      delete column.checkName
      if (column.enumName === undefined) delete column.oneOf
    }
    // Without a default every row has NULL in the new column, and PostgreSQL reads none of them.
    const keys = column.defaultTo === undefined || partitioned ? [] : free("fk_constraint")
    if (keys.length > 0) delete column.references
    return [{ ...action, column }, ...[...checks, ...keys].flatMap(safely)]
  }

  const constrained = (node: DDLNode): DDLNode[] => {
    if (node.type !== "alter_table") return online(node)
    const actions = node.actions.flatMap(safely)
    return actions.length === 0 ? [] : [{ ...node, actions }]
  }
  const additive = diff.additive.flatMap(constrained)
  // PostgreSQL makes only a NOT NULL column an identity column.
  const waits = (node: DDLNode): boolean =>
    (node.type === "reset_identity" && proved.has(node.column)) ||
    (node.type === "alter_table" &&
      node.actions.some(
        (a) => a.kind === "alter_column" && a.set.type === "add_identity" && proved.has(a.column),
      ))
  settle.push(...additive.filter(waits))
  return {
    diff: {
      ...diff,
      dropKeys: diff.dropKeys.flatMap(online),
      additive: [...additive.filter((n) => !waits(n)), ...dropUnfinished()],
      trailing: diff.trailing.flatMap(constrained),
    },
    validate,
    settle,
  }
}
