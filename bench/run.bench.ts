import { test } from "vitest"

import { pgDialect } from "../src/dialect/pg.ts"
import { defineSchema } from "../src/schema/index.ts"
import { sumak } from "../src/sumak.ts"
import { mockDriver } from "../test/helpers/driver.ts"
import { tables } from "./src/schema-sumak.ts"

/** What sumak adds around a driver call that answers at once: the caller's stack and the clock. */

const driver = mockDriver("pg", {
  connection: "pooled",
  query: async () => [],
  execute: async () => ({ affected: 0 }),
})
const open = (callSite: boolean) =>
  sumak({
    dialect: pgDialect(),
    driver,
    schema: defineSchema({ tables }),
    errors: { callSite },
  })
    .selectFrom("users")
    .select("id")
    .toCompiled<{}>()

const captured = open(true)
const bare = open(false)

test("many", async ({ bench }) => {
  await bench.compare(
    bench("errors: { callSite: true } — the default", async () => {
      await captured.many({})
    }),
    bench("errors: { callSite: false }", async () => {
      await bare.many({})
    }),
    bench("errors: { callSite: false } with timeoutMs", async () => {
      await bare.many({}, { timeoutMs: 60_000 })
    }),
  )
})
