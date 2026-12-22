# sumak + Hono

A small shop API on Hono, PostgreSQL and postgres.js: add a product, order it, list the stock.

## Run

```bash
export DATABASE_URL="postgres://postgres:pg@localhost:5432/postgres"
bun install
bun run migrate     # creates tables via `sumak migrate push`
bun run dev
```

```bash
curl -X POST http://localhost:3000/products \
  -H 'content-type: application/json' \
  -d '{"sku":"widget","stock":2}'
curl -X POST http://localhost:3000/orders \
  -H 'content-type: application/json' \
  -d '{"sku":"widget","quantity":1}'
curl http://localhost:3000/products
```

## Worth noting

- **The stock never goes below zero.** The UPDATE takes the quantity only from a row that has it, so two orders at once cannot sell the same item. No row back means there is not enough.
- **One transaction for an order.** The stock and the order change together.
- **The request can cancel its query.** `c.req.raw.signal` goes to `.many()`, and postgres.js stops the statement on the server.
- **The CLI uses the instance of the app.** `sumak.config.ts` exports the `db` of `src/db.ts`.
