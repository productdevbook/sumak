import type { StatementKey } from "../../src/query/statement-key.ts"

const objects = new WeakMap<object, number>()
let count = 0

function idOf(value: object): number {
  let id = objects.get(value)
  if (id === undefined) objects.set(value, (id = ++count))
  return id
}

function textOf(token: unknown): string {
  if (typeof token === "string") return JSON.stringify(token)
  if (typeof token === "symbol") return token.toString()
  if (typeof token === "object" && token !== null) return `#${idOf(token)}`
  return `${typeof token}:${String(token)}`
}

/** The tokens as one text: equal for two keys exactly when the keys are. */
export function keyText(key: StatementKey | undefined): string | undefined {
  return key?.tokens.map(textOf).join(" ")
}
