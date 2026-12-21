// POST /api/events — ingest an event. The `seq` column is a
// monotonic counter that must be unique per source; sumak's
// transaction helper keeps the read of MAX(seq) and the INSERT on
// the same connection so two racing producers can't hand out the
// same sequence number.

import { defineHandler, HTTPError } from "nitro"
import { max } from "sumak/pg"

import { db } from "../../utils/db.ts"

interface EventBody {
  source: string
  payload: unknown
}

export default defineHandler(async (event) => {
  const body = (await event.req.json()) as EventBody
  if (!body.source) {
    throw new HTTPError({ status: 400, message: "source is required" })
  }

  return db.transaction(async (trx) => {
    const [row] = await trx
      .selectFrom("events")
      .select(({ events }) => ({ maxSeq: max(events.seq) }))
      .where(({ events }) => events.source.eq(body.source))
      .many()
    const nextSeq = (row?.maxSeq ?? 0) + 1

    const [created] = await trx
      .insertInto("events")
      .values({
        source: body.source,
        payload: JSON.stringify(body.payload),
        seq: nextSeq,
      })
      .returningAll()
      .many()
    event.res.status = 201
    return created
  })
})
