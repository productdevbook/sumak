import type {
  AlterTableAction,
  CreateTableNode,
  PartitionBoundNode,
  PartitionBoundValue,
} from "../ast/ddl-nodes.ts"
import { assertFeature } from "../dialect/features.ts"
import type { DialectLike } from "../dialect/types.ts"
import { quoteIdentifier, quoteTableRef } from "../utils/identifier.ts"
import { quoteStringLiteral } from "../utils/security.ts"

function value(v: PartitionBoundValue): string {
  if (v === null) return "NULL"
  if (typeof v === "object") return v.value === "MINVALUE" ? "MINVALUE" : "MAXVALUE"
  return typeof v === "string" ? quoteStringLiteral(v, "pg") : String(v)
}

const values = (list: readonly PartitionBoundValue[]): string => `(${list.map(value).join(", ")})`

function boundOf(bound: PartitionBoundNode): string {
  switch (bound.type) {
    case "default":
      return "DEFAULT"
    case "range":
      return `FOR VALUES FROM ${values(bound.from)} TO ${values(bound.to)}`
    case "list":
      return `FOR VALUES IN ${values(bound.values)}`
    case "hash":
      return `FOR VALUES WITH (MODULUS ${Number(bound.modulus)}, REMAINDER ${Number(bound.remainder)})`
  }
}

/** The clause that follows the columns of a partitioned table, or stands in place of them. */
export function printPartitioning(
  node: Pick<CreateTableNode, "partitionBy" | "partitionOf">,
  dialect: DialectLike,
): string {
  assertFeature(dialect, "PARTITIONED_TABLES")
  const parts: string[] = []
  if (node.partitionOf !== undefined) {
    const { table, bound } = node.partitionOf
    parts.push(`PARTITION OF ${quoteTableRef(table.name, "pg", table.schema)} ${boundOf(bound)}`)
  }
  if (node.partitionBy !== undefined) {
    const { strategy, columns } = node.partitionBy
    const by = { range: "RANGE", list: "LIST", hash: "HASH" }[strategy]
    parts.push(`PARTITION BY ${by} (${columns.map((c) => quoteIdentifier(c, "pg")).join(", ")})`)
  }
  return parts.join(" ")
}

export function printPartitionAction(
  action: Extract<AlterTableAction, { kind: "attach_partition" | "detach_partition" }>,
  dialect: DialectLike,
): string {
  assertFeature(dialect, "PARTITIONED_TABLES")
  const { name, schema } = action.partition
  const partition = quoteTableRef(name, "pg", schema)
  return action.kind === "detach_partition"
    ? `DETACH PARTITION ${partition}`
    : `ATTACH PARTITION ${partition} ${boundOf(action.bound)}`
}
