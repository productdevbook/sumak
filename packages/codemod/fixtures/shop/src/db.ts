import { camelCase, createRule, sumak } from "sumak"
import { createOtelListener } from "sumak/otel"
import type { OtelTracer } from "sumak/otel"
import { pgDialect } from "sumak/pg"

import { client, clientDriver } from "./driver.ts"
import { schema } from "./schema.ts"

const unchanged = createRule({ name: "unchanged", match: () => false, apply: (node) => node })

export const connect = (tracer: OtelTracer) =>
  sumak({
    dialect: pgDialect(),
    schema,
    driver: clientDriver(client),
    onQuery: createOtelListener({ tracer, dbSystem: "postgresql", dbName: "shop" }),
    plugins: [camelCase()],
    optimizeQueries: true,
    rules: [unchanged],
  })

export type Db = ReturnType<typeof connect>
