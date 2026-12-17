import { defineSchema, integer, serial, sql, text, timestamp } from "sumak"

export const schema = defineSchema({
  tables: {
    events: {
      id: serial().primaryKey(),
      source: text().notNull(),
      payload: text().notNull(),
      occurredAt: timestamp()
        .notNull()
        .defaultTo(sql`CURRENT_TIMESTAMP`),
      seq: integer().notNull(),
    },
  },
})
