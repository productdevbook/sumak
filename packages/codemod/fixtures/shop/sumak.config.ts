import { defineConfig } from "sumak/cli"
import type { SumakConfig } from "sumak/cli"

import { client, clientDriver } from "./src/driver.ts"
import { schema } from "./src/schema.ts"

const namespace: SumakConfig["namespace"] = "shop"

export default defineConfig({
  dialect: "pg",
  driver: () => clientDriver(client),
  schema: () => schema,
  outFile: "./src/schema.generated.ts",
  namespace,
})
