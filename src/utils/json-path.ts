import type { SQLDialect } from "../types.ts"
import { quoteStringLiteral } from "./security.ts"

/** The SQL literal for a one-step JSONPath: `$[3]` for an array index, `$."key"` for an object key of any spelling. */
export function jsonPathLiteral(step: string, dialect: SQLDialect): string {
  // SQLite 3.45 ends the key at \" and reads \u0022.
  const quote = dialect === "sqlite" ? "\\u0022" : '\\"'
  const member = /^\d+$/.test(step)
    ? `[${step}]`
    : `."${step.replaceAll("\\", "\\\\").replaceAll('"', () => quote)}"`
  return quoteStringLiteral(`$${member}`, dialect)
}
