import type { Driver } from "../../../src/driver/types.ts"
import { dataApiDriver } from "../../../src/drivers/aws-data-api.ts"
import { dataApiEndpoint } from "../../helpers/data-api.ts"
import { openEngine } from "./engines.ts"

/** The driver in front of a stand-in of the RDS Data API, on a database of the test's own. */
export async function openDataApi(
  database: string,
): Promise<{ readonly driver: Driver; close(): Promise<void> }> {
  const created = await openEngine("pg", database)
  await created.close()
  const { client, close } = await dataApiEndpoint(database)
  const driver = dataApiDriver(client, { resourceArn: "cluster", secretArn: "secret", database })
  return { driver, close }
}
