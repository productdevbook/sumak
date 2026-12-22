import { describe, expect, it } from "vitest"

import { nodeSqliteDriver } from "../../src/drivers/node-sqlite.ts"
import { DatabaseSync } from "../helpers/node-sqlite.ts"
import { sqliteChecks } from "./sqlite-checks.ts"

describe("nodeSqliteDriver", () => {
  for (const { name, run } of sqliteChecks(() => new DatabaseSync(":memory:"), nodeSqliteDriver)) {
    it(name, run)
  }

  it("refuses to round an integer past 2^53 nobody declared a bigint", async () => {
    const driver = nodeSqliteDriver(new DatabaseSync(":memory:"))
    await expect(driver.query("SELECT 9007199254740993 AS n", [])).rejects.toMatchObject({
      code: "ERR_OUT_OF_RANGE",
    })
  })
})
