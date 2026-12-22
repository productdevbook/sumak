import { createClient } from "@libsql/client"
import { createClient as createHttpClient } from "@libsql/client/http"
import { createClient as createWebClient } from "@libsql/client/web"

import { libsqlDriver } from "../../../src/drivers/libsql.ts"

libsqlDriver(createClient({ url: "file:app.db", intMode: "bigint" }))
libsqlDriver(createHttpClient({ url: "https://db.example.com", intMode: "bigint" }))
libsqlDriver(createWebClient({ url: "libsql://db.example.com", intMode: "bigint" }))
