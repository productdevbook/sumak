import type { PartitionBoundNode, PartitionBoundValue, PartitionKeyNode } from "../ast/ddl-nodes.ts"
import { InvalidSchemaError } from "../errors.ts"
import { joinTableKey, splitTableKey } from "./table-key.ts"
import type { NormalizedTable, PartitionBy, PartitionDef, PartitionValue } from "./table.ts"

/** A partition of a table, under the key a table with its name would have. */
export interface NamedPartition {
  readonly key: string
  readonly name: string
  readonly bound: PartitionBoundNode
}

/** A partition without a namespace in its name is in that of its table. */
export function partitionKey(table: string, name: string): string {
  return name.includes(".") ? name : joinTableKey(splitTableKey(table).schema, name)
}

export function partitionKeyNode(by: PartitionBy): PartitionKeyNode {
  const [strategy, columns] = Object.entries(by).find(([, v]) => v !== undefined) ?? []
  return { strategy: strategy as PartitionKeyNode["strategy"], columns: [...(columns ?? [])] }
}

/** The key with its columns under other names. */
export function mapPartitionBy(by: PartitionBy, name: (column: string) => string): PartitionBy {
  return Object.fromEntries(
    Object.entries(by).map(([strategy, columns]) => [
      strategy,
      (columns as readonly string[]).map(name),
    ]),
  ) as unknown as PartitionBy
}

function plainValue(value: PartitionValue): PartitionBoundValue {
  if (typeof value === "bigint") return String(value)
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime()))
      throw new InvalidSchemaError("a partition bound is an invalid Date")
    return value.toISOString()
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new InvalidSchemaError(`a partition bound is ${value}, which is not a finite number`)
  }
  return value as PartitionBoundValue
}

const listOf = <T>(value: T | readonly T[]): readonly T[] =>
  Array.isArray(value) ? value : [value as T]

export function partitionBoundNode(def: PartitionDef, columns = 1): PartitionBoundNode {
  if (def === "default") return { type: "default" }
  if ("in" in def) return { type: "list", values: def.in.map(plainValue) }
  if ("modulus" in def) return { type: "hash", modulus: def.modulus, remainder: def.remainder }
  const side = (
    bound: PartitionValue | readonly PartitionValue[] | undefined,
    open: "MINVALUE" | "MAXVALUE",
  ): PartitionBoundValue[] =>
    bound === undefined
      ? Array.from({ length: columns }, () => ({ value: open }))
      : listOf<PartitionValue>(bound).map((v) => (v === null ? { value: open } : plainValue(v)))
  return { type: "range", from: side(def.from, "MINVALUE"), to: side(def.to, "MAXVALUE") }
}

/** A definition as plain JSON, for a snapshot. */
export function plainPartition(def: PartitionDef): PartitionDef {
  const node = partitionBoundNode(def)
  if (def === "default" || node.type === "hash") return def
  if (node.type === "list") return { in: node.values }
  const { from, to } = def as { readonly from?: unknown; readonly to?: unknown }
  return {
    ...(from === undefined || node.type !== "range" ? {} : { from: node.from }),
    ...(to === undefined || node.type !== "range" ? {} : { to: node.to }),
  }
}

const SHAPE = { range: "from and to", list: "in", hash: "modulus and remainder" } as const

function checkBound(where: string, key: PartitionKeyNode, bound: PartitionBoundNode): void {
  const fail = (why: string): never => {
    throw new InvalidSchemaError(`${where} ${why}`)
  }
  if (bound.type === "default") {
    if (key.strategy === "hash")
      fail("is a default partition, which a table partitioned by hash cannot have")
    return
  }
  if (bound.type !== key.strategy) {
    fail(`needs ${SHAPE[key.strategy]}: the table is partitioned by ${key.strategy}`)
  }
  if (bound.type === "hash") {
    const { modulus, remainder } = bound
    if (!Number.isSafeInteger(modulus) || modulus < 1) fail("needs a modulus of 1 or more")
    if (!Number.isSafeInteger(remainder) || remainder < 0 || remainder >= modulus) {
      fail("needs a remainder from 0 to its modulus - 1")
    }
  } else if (bound.type === "list") {
    if (bound.values.length === 0) fail("lists no value")
  } else {
    for (const side of ["from", "to"] as const) {
      const values = bound[side]
      if (values.length !== key.columns.length) {
        fail(`has ${values.length} values in ${side} for ${key.columns.length} key columns`)
      }
      const open = values.findIndex((v) => typeof v === "object")
      if (
        open !== -1 &&
        values.slice(open).some((v) => JSON.stringify(v) !== JSON.stringify(values[open]))
      ) {
        fail(
          `has a value after an open end in ${side}; the columns after it need the same open end`,
        )
      }
    }
  }
}

/** PostgreSQL keeps a unique key per partition, so the key has to name the partition of a row. */
function checkKeys(where: string, table: NormalizedTable, columns: readonly string[]): void {
  const check = (what: string, own: readonly string[]): void => {
    const missing = columns.filter((c) => !own.includes(c))
    if (missing.length === 0) return
    throw new InvalidSchemaError(
      `${where}: ${what} lacks the partition key column ${missing.map((c) => `"${c}"`).join(", ")}; every unique key of a partitioned table holds the whole partition key`,
    )
  }
  const { constraints } = table
  const namesOf = (def: unknown): readonly string[] =>
    Array.isArray(def) ? def : (def as { readonly columns: readonly string[] }).columns
  for (const [name, { _def }] of Object.entries(table.columns)) {
    if (_def.isPrimaryKey) check("the primary key", [name])
    if (_def.isUnique) check(`the unique column "${name}"`, [name])
  }
  if (constraints?.primaryKey !== undefined)
    check("the primary key", namesOf(constraints.primaryKey))
  for (const u of constraints?.uniques ?? []) check("a unique constraint", namesOf(u))
  for (const i of table.indexes ?? []) {
    if (!i.unique) continue
    check(
      `the unique index "${i.name}"`,
      i.columns.flatMap((c) =>
        typeof c === "string" ? [c] : c.column === undefined ? [] : [c.column],
      ),
    )
  }
}

export interface Partitioning {
  readonly by: PartitionKeyNode
  /** Absent when the schema does not list them. */
  readonly partitions?: readonly NamedPartition[]
}

/** The key and the partitions of a table; `undefined` when it is not partitioned. */
export function partitioningOf(table: string, def: NormalizedTable): Partitioning | undefined {
  if (def.partitionBy === undefined) return undefined
  const by = partitionKeyNode(def.partitionBy)
  if (def.partitions === undefined) return { by }
  const partitions = Object.entries(def.partitions).map(([name, p]) => ({
    key: partitionKey(table, name),
    name,
    bound: partitionBoundNode(p, by.columns.length),
  }))
  return { by, partitions }
}

/** {@link partitioningOf}, checked against the rules PostgreSQL has. */
export function partitionsOf(table: string, def: NormalizedTable): Partitioning | undefined {
  const where = `table "${table}"`
  if (def.partitionBy === undefined) {
    if (def.partitions === undefined) return undefined
    throw new InvalidSchemaError(`${where} has partitions and no partitionBy`)
  }
  const found = partitioningOf(table, def)!
  const { by, partitions = [] } = found
  if (!Object.hasOwn(SHAPE, by.strategy) || Object.keys(def.partitionBy).length !== 1) {
    throw new InvalidSchemaError(`${where}: partitionBy takes one of range, list and hash`)
  }
  if (by.columns.length === 0 || new Set(by.columns).size !== by.columns.length) {
    throw new InvalidSchemaError(`${where}: partitionBy needs one or more different columns`)
  }
  if (by.strategy === "list" && by.columns.length > 1) {
    throw new InvalidSchemaError(`${where}: partitionBy list takes one column`)
  }
  const unknown = by.columns.find((c) => !Object.hasOwn(def.columns, c))
  if (unknown !== undefined) {
    throw new InvalidSchemaError(
      `${where}: partitionBy names column "${unknown}", which is not in it`,
    )
  }
  checkKeys(where, def, by.columns)
  for (const { name, bound } of partitions) {
    checkBound(`partition "${name}" of "${table}"`, by, bound)
  }
  if (partitions.filter((p) => p.bound.type === "default").length > 1) {
    throw new InvalidSchemaError(`${where} has more than one default partition`)
  }
  return found
}

/** Two relations of a database cannot have one name. */
export function assertPartitionNames(tables: Readonly<Record<string, NormalizedTable>>): void {
  const taken = new Map<string, string>()
  for (const [table, def] of Object.entries(tables)) {
    for (const name of Object.keys(def.partitions ?? {})) {
      const key = partitionKey(table, name)
      const other = Object.hasOwn(tables, key) ? "a table" : taken.get(key)
      if (other !== undefined) {
        throw new InvalidSchemaError(`partition "${name}" of "${table}" has the name of ${other}`)
      }
      taken.set(key, `a partition of "${table}"`)
    }
  }
}
