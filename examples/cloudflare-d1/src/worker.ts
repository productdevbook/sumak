import { sumak } from "sumak"
import { d1Driver } from "sumak/drivers/d1"
import type { D1Binding } from "sumak/drivers/d1"
import { sqliteDialect } from "sumak/sqlite"

import { schema } from "./schema.ts"

interface Env {
  DB: D1Binding
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const db = sumak({ dialect: sqliteDialect(), driver: d1Driver(env.DB), schema })
    if (new URL(request.url).pathname !== "/notes") {
      return Response.json({ error: "not found" }, { status: 404 })
    }

    if (request.method === "POST") {
      const { author, body } = (await request.json()) as { author: string; body: string }
      // D1 has no open transaction; a batch is what takes effect as a whole or not at all.
      const [, , notes] = await db.batch([
        db.insertInto("authors").values({ name: author }).onConflict(["name"]).doNothing(),
        db
          .update("authors")
          .set(({ authors }) => ({ noteCount: authors.noteCount.add(1) }))
          .where(({ authors }) => authors.name.eq(author)),
        db.insertInto("notes").values({ author, body }).returningAll(),
      ])
      return Response.json(notes[0], { status: 201 })
    }

    const notes = await db.selectFrom("notes").selectAll().orderBy("id", "DESC").limit(50).many()
    return Response.json(notes)
  },
}
