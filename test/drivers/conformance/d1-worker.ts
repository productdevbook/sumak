import type { DriverCapabilities } from "../../../src/driver/types.ts"
import { d1Driver } from "../../../src/drivers/d1.ts"
import type { D1Binding } from "../../../src/drivers/d1.ts"
import { sqliteDialect } from "../../../src/sqlite.ts"
import { driverContract } from "../../../src/testing.ts"
import type { DriverContractTarget } from "../../../src/testing.ts"

export const CAPABILITIES: DriverCapabilities = {
  dialect: "sqlite",
  transactions: "batch",
  savepoints: false,
  isolation: [],
  stream: false,
  cancel: "none",
  namedStatements: false,
  settings: false,
  copy: false,
  maxParameters: 100,
  integers: "safe",
}

export const casesOn = (make: DriverContractTarget["make"]) =>
  driverContract({ dialect: sqliteDialect(), capabilities: CAPABILITIES, make })

interface Env {
  readonly DB: D1Binding & { withSession(constraint: "first-primary"): D1Binding }
}

/** Runs the case the query names against the worker's own binding, or a session of it. */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { searchParams } = new URL(request.url)
    const asked = searchParams.get("case")
    const cases = casesOn(async () => {
      const db = searchParams.has("session") ? env.DB.withSession("first-primary") : env.DB
      return { driver: d1Driver(db), dispose: async () => {} }
    })
    const found = cases.find(({ name }) => name === asked)
    if (!found) return new Response(`there is no case ${asked}`, { status: 404 })
    try {
      await found.run()
      return new Response("passed")
    } catch (error) {
      const text = error instanceof Error ? (error.stack ?? error.message) : String(error)
      return new Response(text, { status: 500 })
    }
  },
}
