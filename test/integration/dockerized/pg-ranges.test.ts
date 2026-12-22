import { describe } from "vitest"

import { rangeCases } from "../range-cases.ts"
import { livePgDatabase } from "./live-pg-database.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env

describe.skipIf(env?.INTEGRATION_DB !== "1")("a live PostgreSQL", () => {
  rangeCases(livePgDatabase("sumak_ranges"))
})
