import { SqlProjectFixture } from "./sql-project.ts"

/** A program of plain JavaScript that runs one SQL file on a driver of its own. */
export const PROGRAM: Readonly<Record<string, string>> = {
  "src/app-schema.mjs": `import { boolean, defineSchema, integer, namedEnum, serial, text } from "sumak"

const mood = namedEnum("mood", ["calm", "loud"])

export const schema = defineSchema({
  enums: [mood],
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      active: boolean().notNull(),
      mood: mood.column(),
    },
    orders: {
      id: serial().primaryKey(),
      userId: integer().notNull().name("user_id"),
      total: integer().notNull(),
      year: integer().notNull(),
    },
  },
})
`,
  "src/answer.mjs": `import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

import spenders from "./top-spenders.sql"

export async function answer(schema, params) {
  const sent = []
  const driver = {
    connection: "single",
    capabilities: {
      dialect: "pg",
      transactions: "none",
      savepoints: false,
      isolation: [],
      stream: false,
      cancel: "none",
      namedStatements: false,
      settings: false,
      copy: false,
    },
    query: async (sql, values) => {
      sent.push({ sql, values })
      return [{ id: 1, name: "Ann", mood: null, spent: "42" }]
    },
    execute: async () => ({ affected: 0 }),
  }
  const db = sumak({ dialect: pgDialect(), schema, driver })
  const rows = await spenders(db, params).many()
  return JSON.stringify({ sent, spent: rows.map((row) => typeof row.spent + " " + row.spent) })
}
`,
  "src/main.mjs": `import { schema } from "./app-schema.mjs"
import { answer } from "./answer.mjs"

console.log(await answer(schema, { active: true, since: 2020 }))
`,
}

/** What the program prints: values are parameters, and an int8 is a bigint. */
export const ANSWER = {
  sent: [
    {
      sql: `SELECT u.id, u.name, u.mood, sum(o.total) AS spent
FROM users u
JOIN orders o ON o.user_id = u.id
WHERE u.active = $1 AND (o.year > $2 OR o.id > $2)
GROUP BY u.id, u.name, u.mood
ORDER BY spent DESC`,
      values: [true, 2020],
    },
  ],
  spent: ["bigint 42"],
}

export const runProject = (
  files: Readonly<Record<string, string>> = {},
  options: unknown = { schema: "./src/app-schema.mjs" },
): SqlProjectFixture => new SqlProjectFixture({ ...PROGRAM, ...files }, options)
