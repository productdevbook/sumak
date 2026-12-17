import { defineSchema, integer, serial, sql, text, timestamp } from "sumak"

export const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      email: text().notNull().unique(),
      name: text().notNull(),
      createdAt: timestamp()
        .notNull()
        .defaultTo(sql`CURRENT_TIMESTAMP`),
    },
    posts: {
      id: serial().primaryKey(),
      authorId: integer().notNull().references("users", "id"),
      title: text().notNull(),
      body: text().notNull(),
      publishedAt: timestamp(),
    },
  },
})
