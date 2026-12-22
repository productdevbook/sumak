import { neon } from "@neondatabase/serverless"

import { neonHttpDriver } from "../../../src/drivers/neon-http.ts"

const url = "postgresql://app:secret@db.example.neon.tech/app"
neonHttpDriver(neon(url))
neonHttpDriver(neon(url, { fullResults: true }))
neonHttpDriver(neon(url, { arrayMode: true, authToken: "token" }))
