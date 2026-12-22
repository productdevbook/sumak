import type { Driver } from "../driver/types.ts"
import type { PartitionBy, PartitionDef, PartitionValue, RangePartition } from "../schema/table.ts"

/** The key of one partitioned table as PostgreSQL has it. */
export interface PgPartitionKey {
  readonly table: string
  /** `RANGE (created_at)` */
  readonly definition: string
  readonly strategy: "range" | "list" | "hash"
  readonly columns: readonly string[]
  /** One of the key columns is an expression, which `columns` lacks. */
  readonly computed: boolean
}

export interface PgPartition {
  readonly table: string
  readonly namespace: string
  readonly name: string
  /** `FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')` or `DEFAULT` */
  readonly bound: string
  /** The partition is partitioned itself. */
  readonly nested: boolean
}

const STRATEGIES = { r: "range", l: "list", h: "hash" } as const

/** The keys of the partitioned tables in `namespace` and the partitions right below them. */
export async function readPartitions(
  driver: Driver,
  namespace: string,
): Promise<{ keys: PgPartitionKey[]; partitions: PgPartition[] }> {
  const keys = (await driver.query(
    `SELECT c.relname AS tbl, pg_get_partkeydef(c.oid) AS def, p.partstrat::text AS strategy,
            0 = ANY(p.partattrs::int2[]) AS computed,
            ARRAY(SELECT a.attname::text FROM unnest(p.partattrs::int2[]) WITH ORDINALITY u(num, ord)
                    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = u.num
                   ORDER BY u.ord) AS cols
       FROM pg_partitioned_table p
       JOIN pg_class c ON c.oid = p.partrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND NOT c.relispartition
      ORDER BY c.relname`,
    [namespace],
  )) as {
    tbl: string
    def: string
    strategy: keyof typeof STRATEGIES
    computed: boolean
    cols: string[]
  }[]
  const partitions = (await driver.query(
    `SELECT t.relname AS tbl, cn.nspname AS ns, c.relname AS name,
            pg_get_expr(c.relpartbound, c.oid) AS bound, c.relkind = 'p' AS nested
       FROM pg_inherits i
       JOIN pg_class t ON t.oid = i.inhparent
       JOIN pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_class c ON c.oid = i.inhrelid
       JOIN pg_namespace cn ON cn.oid = c.relnamespace
      WHERE n.nspname = $1 AND t.relkind = 'p' AND NOT t.relispartition AND NOT i.inhdetachpending
      ORDER BY t.relname, cn.nspname, c.relname`,
    [namespace],
  )) as { tbl: string; ns: string; name: string; bound: string; nested: boolean }[]
  return {
    keys: keys.map((k) => ({
      table: k.tbl,
      definition: k.def,
      strategy: STRATEGIES[k.strategy],
      columns: [...k.cols],
      computed: k.computed,
    })),
    partitions: partitions.map((r) => ({
      table: r.tbl,
      namespace: r.ns,
      name: r.name,
      bound: r.bound,
      nested: r.nested,
    })),
  }
}

/** A key with an expression has the text of the whole key as its column, which no schema can match. */
export function partitionByOf(key: PgPartitionKey): PartitionBy {
  const text = key.definition.slice(key.definition.indexOf("(") + 1, -1)
  const columns = key.computed ? [text] : [...key.columns]
  return { [key.strategy]: columns } as unknown as PartitionBy
}

const TOKEN = /'(?:[^']|'')*'|[^\s,]+/g

function valuesOf(list: string): PartitionValue[] {
  return [...list.matchAll(TOKEN)].map(([token]): PartitionValue => {
    if (token.startsWith("'")) return token.slice(1, -1).replaceAll("''", "'")
    if (token === "NULL") return null
    if (token === "MINVALUE" || token === "MAXVALUE") return { value: token }
    if (token === "true" || token === "false") return token === "true"
    return String(Number(token)) === token ? Number(token) : token
  })
}

const isOpen = (value: PartitionValue, end: "MINVALUE" | "MAXVALUE"): boolean =>
  value !== null && typeof value === "object" && !(value instanceof Date) && value.value === end

function sideOf(list: string, end: "MINVALUE" | "MAXVALUE"): RangePartition["from"] {
  const values = valuesOf(list).map((v) => (isOpen(v, end) ? null : v))
  if (values.every((v) => v === null)) return undefined
  return values.length === 1 ? values[0]! : values
}

/** The definition `pg_get_expr` prints for a partition bound. */
export function parsePartitionBound(text: string): PartitionDef {
  const hash = /^FOR VALUES WITH \(modulus (\d+), remainder (\d+)\)$/i.exec(text)
  if (hash !== null) return { modulus: Number(hash[1]), remainder: Number(hash[2]) }
  const list = /^FOR VALUES IN \((.*)\)$/s.exec(text)
  if (list !== null) return { in: valuesOf(list[1]!) }
  const range = /^FOR VALUES FROM \(((?:'(?:[^']|'')*'|[^'])*?)\) TO \((.*)\)$/s.exec(text)
  if (range === null) return "default"
  const from = sideOf(range[1]!, "MINVALUE")
  const to = sideOf(range[2]!, "MAXVALUE")
  return { ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) }
}
