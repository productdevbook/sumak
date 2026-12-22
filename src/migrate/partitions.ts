import type {
  AlterTableAction,
  CreateTableNode,
  DDLNode,
  PartitionBoundNode,
  PartitionKeyNode,
} from "../ast/ddl-nodes.ts"
import { InvalidMigrationPlanError } from "../errors.ts"
import { partitioningOf, partitionsOf } from "../schema/partitions.ts"
import type { NamedPartition } from "../schema/partitions.ts"
import type { NormalizedTable } from "../schema/table.ts"
import { tableRefOf } from "./diff.ts"

function createPartition(table: string, { key, bound }: NamedPartition): CreateTableNode {
  return {
    type: "create_table",
    table: tableRefOf(key),
    columns: [],
    constraints: [],
    partitionOf: { table: tableRefOf(table), bound },
  }
}

/** The statements that create the partitions of a new table. */
export function partitionTables(table: string, def: NormalizedTable): CreateTableNode[] {
  return (partitionsOf(table, def)?.partitions ?? []).map((p) => createPartition(table, p))
}

const describeKey = (by: PartitionKeyNode | undefined): string =>
  by === undefined
    ? "no partitions"
    : `${by.strategy} (${by.columns.map((c) => `"${c}"`).join(", ")})`

const sameBound = (a: PartitionBoundNode, b: PartitionBoundNode): boolean =>
  JSON.stringify(a) === JSON.stringify(b)

/**
 * The steps between the partitions of a table on two sides. One that is new is created, one that is
 * gone is dropped with its rows, and one with other bounds is detached and attached, which keeps its
 * rows and fails when one is out of the new bounds. A side that does not list its partitions
 * changes none.
 */
export function diffPartitions(
  table: string,
  before: NormalizedTable,
  after: NormalizedTable,
): { drop: DDLNode[]; change: DDLNode[] } {
  const was = partitioningOf(table, before)
  const wanted = partitionsOf(table, after)
  if (JSON.stringify(was?.by) !== JSON.stringify(wanted?.by)) {
    throw new InvalidMigrationPlanError(
      `cannot change the partitioning of table "${table}" from ${describeKey(was?.by)} to ${describeKey(wanted?.by)}: PostgreSQL has no ALTER for it; create a new table, copy the rows and drop the old one`,
    )
  }
  if (was?.partitions === undefined || wanted?.partitions === undefined) {
    return { drop: [], change: [] }
  }
  const old = new Map(was.partitions.map((p) => [p.key, p]))
  const next = new Set(wanted.partitions.map((p) => p.key))
  const alter = (action: AlterTableAction): DDLNode => ({
    type: "alter_table",
    table: tableRefOf(table),
    actions: [action],
  })
  const moved = wanted.partitions.filter((p) => {
    const current = old.get(p.key)
    return current !== undefined && !sameBound(current.bound, p.bound)
  })
  return {
    drop: was.partitions
      .filter((p) => !next.has(p.key))
      .map((p) => ({ type: "drop_table", table: tableRefOf(p.key), ifExists: true })),
    change: [
      ...moved.map((p) => alter({ kind: "detach_partition", partition: tableRefOf(p.key) })),
      ...moved.map((p) =>
        alter({ kind: "attach_partition", partition: tableRefOf(p.key), bound: p.bound }),
      ),
      ...wanted.partitions.filter((p) => !old.has(p.key)).map((p) => createPartition(table, p)),
    ],
  }
}
