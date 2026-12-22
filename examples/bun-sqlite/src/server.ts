import { db } from "./db.ts"

const server = Bun.serve({
  port: Number(process.env.PORT) || 3000,
  routes: {
    "/todos": {
      GET: async () => Response.json(await db.selectFrom("todos").selectAll().orderBy("id").many()),
      POST: async (request) => {
        const { title } = (await request.json()) as { title: string }
        const todo = await db.insertInto("todos").values({ title }).returningAll().one()
        return Response.json(todo, { status: 201 })
      },
    },
    "/todos/:id/done": {
      POST: async (request) => {
        const todo = await db
          .update("todos")
          .set({ done: true })
          .where(({ todos }) => todos.id.eq(Number(request.params.id)))
          .returningAll()
          .first()
        return todo ? Response.json(todo) : Response.json({ error: "not found" }, { status: 404 })
      },
    },
  },
})

console.log(`listening on :${server.port}`)
