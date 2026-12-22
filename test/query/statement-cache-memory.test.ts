import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"

import { expect, it } from "vitest"

import { integer, jsonb, serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"
import { dialects } from "./fixture.ts"

const schema = defineSchema({
  tables: { notes: { id: serial().primaryKey(), size: integer(), body: jsonb() } },
})

setFlagsFromString("--expose-gc")
const collect = runInNewContext("gc") as () => void

it("the kept texts hold no value of the statements they were made from", async () => {
  const driver = mockDriver("pg", {
    query: async () => [{ id: 1, body: null }],
    execute: async () => ({ affected: 1 }),
  })
  const db = sumak({ dialect: dialects.pg, schema, driver })
  const bodies: WeakRef<object>[] = []
  const send = async (size: number): Promise<void> => {
    const body = { text: "x".repeat(1000), size }
    bodies.push(new WeakRef(body))
    await db.insertInto("notes").values({ size, body }).returning("id", "body").many()
  }
  for (let i = 0; i < 5; i++) await send(i)
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    collect()
  }
  expect(bodies.map((body) => body.deref())).toEqual(bodies.map(() => undefined))
  expect(db.insertInto("notes").values({ size: 9, body: {} }).toSQL().params).toEqual([9, "{}"])
})
