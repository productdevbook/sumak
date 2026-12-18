import type { SQLDialect } from "../types.ts"
import { quoteStringLiteral } from "./security.ts"

/** The SQL literal for a one-step JSONPath: `$[3]` for an array index, `$."key"` for an object key of any spelling. */
export function jsonPathLiteral(step: string, dialect: SQLDialect): string {
  const member = /^\d+$/.test(step)
    ? `[${step}]`
    : `."${step.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
  return quoteStringLiteral(`$${member}`, dialect)
}
