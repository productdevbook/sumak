import { describe } from "vitest"

import { trigramCases } from "../trigram-cases.ts"
import { livePgDatabase } from "./live-pg-database.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env

describe.skipIf(env?.INTEGRATION_DB !== "1")("a live PostgreSQL", () => {
  trigramCases(livePgDatabase("sumak_trigram", "pg_trgm"))
})
