import { defineSchema, serial, sql, text, timestamp } from "sumak"

export const schema = defineSchema({
  tables: {
    events: {
      id: serial().primaryKey(),
      userId: text().notNull(),
      kind: text().notNull(),
      payload: text().notNull(),
      at: timestamp()
        .notNull()
        .defaultTo(sql`CURRENT_TIMESTAMP`),
    },
  },
})
