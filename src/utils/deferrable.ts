import type { Deferrable } from "../ast/ddl-nodes.ts"

/** What a key says about deferral, or `""` for one that is checked at once, which is the default. */
export function deferrableClause(
  value: Deferrable | undefined,
): "" | "DEFERRABLE" | "DEFERRABLE INITIALLY DEFERRED" {
  if (value === undefined || value === false) return ""
  return typeof value === "object" && value.initiallyDeferred === true
    ? "DEFERRABLE INITIALLY DEFERRED"
    : "DEFERRABLE"
}
