import { defineSchema, integer, serial, text } from "sumak"

export const schema = defineSchema({
  casing: "snake_case",
  tables: {
    products: {
      id: serial().primaryKey(),
      sku: text().notNull().unique(),
      stock: integer().notNull(),
    },
    orders: {
      id: serial().primaryKey(),
      productId: integer().notNull().references("products", "id"),
      quantity: integer().notNull(),
    },
  },
})
