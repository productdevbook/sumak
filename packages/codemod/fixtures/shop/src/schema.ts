import { defineSchema, defineTable, integer, serial, text, timestamp } from "sumak/schema"
import type { Insertable, Selectable } from "sumak/schema"

const orders = defineTable(
  "orders",
  {
    id: serial().primaryKey(),
    customer_id: integer().notNull().references("customers", "id"),
    total_cents: integer().notNull(),
  },
  { indexes: [{ name: "orders_customer", columns: ["customer_id"] }] },
)

export const schema = defineSchema({
  tables: {
    customers: {
      id: serial().primaryKey(),
      full_name: text().notNull(),
      utm_a_b: text(),
      created_at: timestamp(),
    },
    orders,
  },
})

export type Customer = Selectable<typeof schema.tables.customers>
export type NewCustomer = Insertable<typeof schema.tables.customers>
