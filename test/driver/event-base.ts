import type { QueryEventBase } from "../../src/driver/types.ts"

/** The fields every event of a statement outside a transaction has. */
export const EVENT_BASE = {
  sensitiveParams: [],
  engine: "pg",
  tables: [],
  depth: 0,
  attempt: 1,
} satisfies Partial<QueryEventBase>
