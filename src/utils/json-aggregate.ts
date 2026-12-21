/** The output a guarded MariaDB statement adds: the size at which the server cuts an aggregate. @internal */
export const PACKET_COLUMN = "sumak_packet"

/** What a guarded MariaDB statement starts with. @internal */
export const GUARD_PREFIX = "SET STATEMENT group_concat_max_len=4294967295 FOR "

/** @internal */
export function isJsonAggregateName(name: string): boolean {
  const upper = name.toUpperCase()
  return upper === "JSON_AGG" || upper === "JSON_ARRAYAGG"
}

/** Whether a JSON aggregate is called anywhere under `value`. @internal */
export function hasJsonAggregate(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasJsonAggregate)
  if (typeof value !== "object" || value === null) return false
  const node = value as { readonly type?: unknown; readonly name?: unknown }
  if (node.type === "param") return false
  if (node.type === "function_call" && isJsonAggregateName(String(node.name))) return true
  return Object.values(value).some(hasJsonAggregate)
}
