// GET /api/events — list the most recent events, paginated by a
// ?before=<seq> cursor. The handler returns the rows; Nitro sends
// them as JSON.

import { defineHandler } from "nitro"
import { getQuery } from "nitro/h3"

import { db } from "../../utils/db.ts"

export default defineHandler((event) => {
  const query = getQuery(event)
  const before = query.before === undefined ? undefined : Number(query.before)
  const limit = Math.min(Number(query.limit ?? 50), 500)

  return db
    .selectFrom("events")
    .select("id", "source", "payload", "occurredAt", "seq")
    .$if(before !== undefined, (q) => q.where(({ events }) => events.seq.lt(before!)))
    .orderBy("seq", "DESC")
    .limit(limit)
    .many()
})
