import { defineSchema, serial, text } from "sumak"

export const schema = defineSchema({
  tables: {
    entries: {
      id: serial().primaryKey(),
      name: text().notNull(),
      message: text().notNull(),
    },
  },
})
