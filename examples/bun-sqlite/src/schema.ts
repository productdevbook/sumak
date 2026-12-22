import { boolean, defineSchema, serial, text } from "sumak"

export const schema = defineSchema({
  tables: {
    todos: {
      id: serial().primaryKey(),
      title: text().notNull(),
      done: boolean().notNull().defaultTo(false),
    },
  },
})
