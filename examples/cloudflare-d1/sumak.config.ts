import { sumak } from "sumak"
import { defineConfig } from "sumak/cli"
import { sqliteDialect } from "sumak/sqlite"

import { schema } from "./src/schema.ts"

export default defineConfig({
  db: sumak({ dialect: sqliteDialect(), schema }),
})
