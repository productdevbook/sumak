import { defineSchema, integer, serial, sql, text, timestamp } from "sumak"

export const schema = defineSchema({
  casing: "snake_case",
  tables: {
    products: {
      id: serial().primaryKey(),
      sku: text().notNull().unique(),
      name: text().notNull(),
      priceCents: integer().notNull().check("price_cents > 0"),
      createdAt: timestamp()
        .notNull()
        .defaultTo(sql`CURRENT_TIMESTAMP`),
    },
  },
})
