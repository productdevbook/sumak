/** The output a guarded MariaDB statement adds: the size at which the server cuts an aggregate. @internal */
export const PACKET_COLUMN = "sumak_packet"

/** What a guarded MariaDB statement starts with. @internal */
export const GUARD_PREFIX = "SET STATEMENT group_concat_max_len=4294967295 FOR "

/** @internal */
export function isJsonAggregateName(name: string): boolean {
  const upper = name.toUpperCase()
  return upper === "JSON_AGG" || upper === "JSON_ARRAYAGG"
}

/** @internal */
export function isTextAggregateName(name: string): boolean {
  const upper = name.toUpperCase()
  return upper === "STRING_AGG" || upper === "GROUP_CONCAT"
}

function calls(value: unknown, matches: (name: string) => boolean): boolean {
  if (Array.isArray(value)) return value.some((item) => calls(item, matches))
  if (typeof value !== "object" || value === null) return false
  const node = value as { readonly type?: unknown; readonly name?: unknown }
  if (node.type === "param") return false
  if (node.type === "json_from") return true
  if (node.type === "function_call" && matches(String(node.name))) return true
  return Object.values(value).some((item) => calls(item, matches))
}

/** Whether a JSON aggregate, or a `json_from`, stands anywhere under `value`. @internal */
export function hasJsonAggregate(value: unknown): boolean {
  return calls(value, isJsonAggregateName)
}

/** Whether an aggregate that MariaDB cuts is called anywhere under `value`. @internal */
export function hasCutAggregate(value: unknown): boolean {
  return calls(value, (name) => isJsonAggregateName(name) || isTextAggregateName(name))
}
