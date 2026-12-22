import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { rewrite } from "./rewrite.ts"

const dir = "packages/codemod/fixtures/shop"
const sources = Object.fromEntries(
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => name.replaceAll("\\", "/"))
    .filter((name) => statSync(join(dir, name)).isFile())
    .filter((name) => name.endsWith(".ts") || name === "package.json")
    .map((name) => [name, readFileSync(join(dir, name), "utf8")]),
)
const { files, places } = rewrite(sources)

describe("the shop fixture", () => {
  it("has the schema of 1.0", () => {
    expect(files["src/schema.ts"])
      .toBe(`import { defineSchema, defineTable, integer, serial, text, timestamp } from "sumak"
import type { InferInsertModel, InferSelectModel } from "sumak"

const orders = defineTable(
  "orders",
  {
    id: serial().primaryKey(),
    customerId: integer().notNull().references("customers", "id"),
    totalCents: integer().notNull(),
  },
  { indexes: [{ name: "orders_customer", columns: ["customerId"] }] },
)

export const schema = defineSchema({
  casing: "snake_case",
  tables: {
    customers: {
      id: serial().primaryKey(),
      fullName: text().notNull(),
      utmAB: text().name("utm_a_b"),
      createdAt: timestamp(),
    },
    orders,
  },
})

export type Customer = InferSelectModel<typeof schema.tables.customers>
export type NewCustomer = InferInsertModel<typeof schema.tables.customers>
`)
  })

  it("has the instance of 1.0", () => {
    expect(files["src/db.ts"]).toContain(`import { createRule, sumak } from "sumak"\n`)
    expect(files["src/db.ts"]).toContain(`  sumak({
    dialect: pgDialect(),
    schema,
    driver: clientDriver(client),
    onQuery: createOtelListener({ tracer, namespace: "shop" }),
    optimize: { rules: [unchanged] },
  })
`)
  })

  it("has the config of 1.0", () => {
    expect(files["sumak.config.ts"]).toBe(`import { defineConfig } from "sumak/cli"
import type { CliConfig } from "sumak/cli"
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

import { client, clientDriver } from "./src/driver.ts"
import { schema } from "./src/schema.ts"

const namespace: CliConfig["namespace"] = "shop"

export default defineConfig({
  db: async () =>
    sumak({
      dialect: pgDialect(),
      driver: await clientDriver(client),
      schema,
    }),
  introspect: { outFile: "./src/schema.generated.ts" },
  namespace,
})
`)
    expect(files["package.json"]).toContain('"migrate": "sumak migrate push"')
  })

  it("lists each edit of shop.patch by line and heading", () => {
    expect(places).toEqual([
      "src/customers.ts:37 #column-names",
      "src/customers.ts:44 #database-errors",
      "src/db.ts:16 #logs-events-and-opentelemetry",
      "src/driver.ts:14 #driver-capabilities",
    ])
  })

  it("comes to the text shop.patch starts from", () => {
    const patch = readFileSync(`${dir}.patch`, "utf8")
    for (const part of patch.split(/^diff --git /m).slice(1)) {
      const path = /^a\/(\S+)/.exec(part)![1]!
      for (const hunk of part.split(/^@@.*\n/m).slice(1)) {
        const before = hunk
          .split("\n")
          .filter((line) => /^[ -]/.test(line))
          .map((line) => line.slice(1))
          .join("\n")
        expect(files[path], path).toContain(before)
      }
    }
  })
})
