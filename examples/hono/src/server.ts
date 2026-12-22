import { serve } from "@hono/node-server"
import { Hono } from "hono"
import { and } from "sumak"

import { db } from "./db.ts"

const app = new Hono()

// The signal of the request cancels the query on the server when the client goes away.
app.get("/products", async (c) => {
  const products = await db
    .selectFrom("products")
    .select("sku", "stock")
    .orderBy("sku")
    .many({ signal: c.req.raw.signal })
  return c.json(products)
})

app.post("/products", async (c) => {
  const { sku, stock } = await c.req.json<{ sku: string; stock: number }>()
  const product = await db.insertInto("products").values({ sku, stock }).returningAll().one()
  return c.json(product, 201)
})

app.post("/orders", async (c) => {
  const { sku, quantity } = await c.req.json<{ sku: string; quantity: number }>()
  const order = await db.transaction(async (trx) => {
    const product = await trx
      .update("products")
      .set(({ products }) => ({ stock: products.stock.sub(quantity) }))
      .where(({ products }) => and(products.sku.eq(sku), products.stock.gte(quantity)))
      .returning("id")
      .first()
    if (!product) return null
    return trx.insertInto("orders").values({ productId: product.id, quantity }).returningAll().one()
  })
  return order ? c.json(order, 201) : c.json({ error: "not enough in stock" }, 409)
})

serve({ fetch: app.fetch, port: Number(process.env.PORT) || 3000 })
