export interface TableKey {
  readonly schema?: string
  readonly name: string
}

export function splitTableKey(key: string): TableKey {
  const dot = key.indexOf(".")
  return dot === -1 ? { name: key } : { schema: key.slice(0, dot), name: key.slice(dot + 1) }
}

export function joinTableKey(schema: string | undefined, name: string): string {
  return schema === undefined ? name : `${schema}.${name}`
}
