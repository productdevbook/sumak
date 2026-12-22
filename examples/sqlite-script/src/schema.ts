import { defineSchema, integer, serial, text } from "sumak"

export const schema = defineSchema({
  tables: {
    expenses: {
      id: serial().primaryKey(),
      day: text().notNull(),
      category: text().notNull(),
      cents: integer().notNull(),
    },
  },
})
