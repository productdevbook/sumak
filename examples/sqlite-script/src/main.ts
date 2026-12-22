import { readFile } from "node:fs/promises"

import { count, sum } from "sumak/sqlite"

import { db } from "./db.ts"

const text = await readFile("expenses.csv", "utf8")
const rows = text
  .trim()
  .split("\n")
  .slice(1)
  .map((line) => {
    const [day = "", category = "", cents = ""] = line.split(",")
    return { day, category, cents: Number(cents) }
  })

// The import replaces the last one, or leaves it when a row fails.
await db.transaction(async (trx) => {
  await trx.deleteFrom("expenses").allRows().exec()
  await trx.insertMany("expenses", rows).exec()
})

const report = await db
  .selectFrom("expenses")
  .select(({ expenses }) => ({
    category: expenses.category,
    entries: count(),
    cents: sum(expenses.cents),
  }))
  .groupBy("category")
  .orderBy("category")
  .many()
console.table(report)

await db.close()
