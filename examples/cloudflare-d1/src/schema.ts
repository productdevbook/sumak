import { defineSchema, integer, serial, text } from "sumak"

export const schema = defineSchema({
  casing: "snake_case",
  tables: {
    authors: {
      name: text().primaryKey(),
      noteCount: integer().notNull().defaultTo(0),
    },
    notes: {
      id: serial().primaryKey(),
      author: text().notNull().references("authors", "name"),
      body: text().notNull(),
    },
  },
})
