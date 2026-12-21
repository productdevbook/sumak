const isInsert = /^\s*(?:\/\*[^]*?\*\/\s*)?(?:set statement [^]*? for )?insert\b/i

export function isInsertStatement(sql: string): boolean {
  return isInsert.test(sql)
}

export function insertIdOf(
  raw: number | bigint | string | null | undefined,
): number | bigint | undefined {
  if (raw === undefined || raw === null) return undefined
  const id = typeof raw === "bigint" ? raw : typeof raw === "string" ? BigInt(raw) : raw
  if (id === 0 || id === 0n) return undefined
  if (typeof id === "number") return id
  return id <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(id) : id
}
