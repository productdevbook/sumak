import { db } from "./db.ts"

Deno.serve({ port: Number(Deno.env.get("PORT")) || 3000 }, async (request) => {
  if (new URL(request.url).pathname !== "/entries") {
    return Response.json({ error: "not found" }, { status: 404 })
  }
  if (request.method === "POST") {
    const { name, message } = (await request.json()) as { name: string; message: string }
    const entry = await db.insertInto("entries").values({ name, message }).returningAll().one()
    return Response.json(entry, { status: 201 })
  }
  const entries = await db.selectFrom("entries").selectAll().orderBy("id", "DESC").limit(50).many()
  return Response.json(entries)
})
