import postgres from "postgres"
import { sumak } from "sumak"
import { postgresJsDriver } from "sumak/drivers/postgres-js"
import { pgDialect } from "sumak/pg"

import { schema } from "./schema.ts"

const sql = postgres(process.env.DATABASE_URL!)

export const db = sumak({ dialect: pgDialect(), driver: postgresJsDriver(sql), schema })
