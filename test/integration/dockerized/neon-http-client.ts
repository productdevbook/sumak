import { neon, neonConfig } from "@neondatabase/serverless"

import type { Driver } from "../../../src/driver/types.ts"
import { neonHttpDriver } from "../../../src/drivers/neon-http.ts"
import { neonEndpoint } from "../../helpers/neon-endpoint.ts"
import { openEngine } from "./engines.ts"

/** The `neon()` function in front of a stand-in of its endpoint, on a database of the test's own. */
export async function openNeonHttp(
  database: string,
): Promise<{ readonly driver: Driver; close(): Promise<void> }> {
  const created = await openEngine("pg", database)
  await created.close()
  const endpoint = await neonEndpoint(database)
  neonConfig.fetchEndpoint = endpoint.url
  const sql = neon("postgresql://app:secret@neon.example/app")
  return { driver: neonHttpDriver(sql), close: endpoint.close }
}
