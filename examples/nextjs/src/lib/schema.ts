import { defineSchema, integer, serial, sql, text, timestamp } from "sumak"

export const schema = defineSchema({
  tables: {
    tasks: {
      id: serial().primaryKey(),
      tenantId: integer().notNull(),
      title: text().notNull(),
      doneAt: timestamp(),
      createdAt: timestamp()
        .notNull()
        .defaultTo(sql`CURRENT_TIMESTAMP`),
    },
  },
})
