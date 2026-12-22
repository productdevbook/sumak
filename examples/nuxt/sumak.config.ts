import { Pool } from "pg"
import { sumak } from "sumak"
import { defineConfig } from "sumak/cli"
import { pgDriver } from "sumak/drivers/pg"
import { pgDialect } from "sumak/pg"

import { schema } from "./server/utils/schema.ts"

export default defineConfig({
  db: () =>
    sumak({
      dialect: pgDialect(),
      driver: pgDriver(new Pool({ connectionString: process.env.DATABASE_URL })),
      schema,
    }),
})
