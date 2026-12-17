// PATCH /api/tasks/:id — toggle a task's completion. Honours the
// client-request AbortSignal so a disconnect cancels the query
// server-side instead of running against nothing.

import { sql } from "sumak"
import { case_ } from "sumak/pg"

export default defineEventHandler(async (event) => {
  const id = Number(getRouterParam(event, "id"))
  if (!Number.isFinite(id)) {
    throw createError({ statusCode: 400, statusMessage: "invalid id" })
  }
  const tid = Number(getCookie(event, "tid") ?? 1)
  const db = dbFor(tid)

  // H3 exposes the incoming request's AbortSignal via `event.node.req`
  // — propagate it down to the driver so long-running updates get
  // cancelled if the client goes away.
  const signal = event.node.req.signal ?? undefined

  await db
    .update("tasks")
    .set(({ tasks }) => ({
      doneAt: case_()
        .when(tasks.doneAt.isNull(), sql<Date>`CURRENT_TIMESTAMP`)
        .else_(sql<Date | null>`NULL`)
        .end(),
    }))
    .where(({ tasks }) => tasks.id.eq(id))
    .exec({ signal })

  return { ok: true }
})
