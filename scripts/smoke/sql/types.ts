import type { SqlFileDb } from "sumak/sql"

import activeUsers from "./active-users.sql"

declare const db: SqlFileDb<"pg">

export const rows: Promise<{ id: number; name: string; total: bigint | null }[]> = activeUsers(db, {
  active: true,
  after: 7,
}).many()

// @ts-expect-error a parameter has the type of its place in the statement
activeUsers(db, { active: "yes", after: 7 })
// @ts-expect-error every parameter is needed
activeUsers(db, { active: true })
// @ts-expect-error the row holds what the statement selects
rows.then(([row]) => row?.email)
