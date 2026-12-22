import postgres from "postgres"
import { sumak } from "sumak"
import { postgresJsDriver } from "sumak/drivers/postgres-js"
import { pgDialect } from "sumak/pg"

import { schema } from "./schema.ts"

const url = Deno.env.get("DATABASE_URL")
if (!url) throw new Error("DATABASE_URL is not set")

export const db = sumak({ dialect: pgDialect(), driver: postgresJsDriver(postgres(url)), schema })
