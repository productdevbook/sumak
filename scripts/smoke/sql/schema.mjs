import { boolean, defineSchema, serial, text } from "sumak"

export const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      active: boolean().notNull(),
    },
  },
})
