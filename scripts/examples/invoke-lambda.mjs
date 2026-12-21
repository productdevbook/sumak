import assert from "node:assert/strict"

import { Pool } from "pg"
import { sumak } from "sumak"
import { pgDriver } from "sumak/drivers/pg"
import { applyMigration } from "sumak/migrate"
import { pgDialect } from "sumak/pg"

import { handler } from "./src/handler.ts"
import { schema } from "./src/schema.ts"

const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const db = sumak({ dialect: pgDialect(), schema, driver: pgDriver(pool) })
await applyMigration(db, {}, schema)

const event = { userId: "ada", kind: "signup", payload: { plan: "pro" } }
const { id } = await handler(event, { getRemainingTimeInMillis: () => 10_000 })
const row = await db
  .selectFrom("events")
  .select("userId", "kind", "payload")
  .where(({ events }) => events.id.eq(id))
  .one()
assert.deepEqual(row, { userId: "ada", kind: "signup", payload: '{"plan":"pro"}' })
console.log("the handler wrote event", id)
process.exit(0)
