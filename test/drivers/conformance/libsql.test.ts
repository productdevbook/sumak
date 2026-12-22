import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { createClient } from "@libsql/client"
import { describe, it } from "vitest"

import { libsqlDriver } from "../../../src/drivers/libsql.ts"
import { sqliteDialect } from "../../../src/sqlite.ts"
import { driverContract } from "../../../src/testing.ts"

const databases: Record<string, () => { url: string; remove: () => void }> = {
  "a file": () => {
    const dir = mkdtempSync(join(tmpdir(), "sumak-libsql-"))
    return {
      url: pathToFileURL(join(dir, "contract.db")).href,
      remove: () => rmSync(dir, { recursive: true, force: true }),
    }
  },
  ":memory:": () => ({ url: ":memory:", remove: () => {} }),
}

describe.each(Object.entries(databases))("libsqlDriver on %s", (_name, open) => {
  const cases = driverContract({
    dialect: sqliteDialect(),
    capabilities: {
      dialect: "sqlite",
      transactions: "interactive",
      savepoints: true,
      isolation: [],
      stream: false,
      cancel: "none",
      namedStatements: false,
      settings: false,
      copy: false,
    },
    async make() {
      const { url, remove } = open()
      const client = createClient({ url, intMode: "bigint" })
      return {
        driver: libsqlDriver(client),
        async dispose() {
          client.close()
          remove()
        },
      }
    },
  })
  for (const { name, run } of cases) it(name, run)
})
