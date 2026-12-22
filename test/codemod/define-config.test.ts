import { describe, expect, it } from "vitest"

import { rewrite } from "./rewrite.ts"

const schema = `import { defineSchema, serial } from "sumak"

export const schema = defineSchema({ tables: { users: { id: serial().primaryKey() } } })
`
const config = (text: string) => {
  const { files, places } = rewrite({ "src/schema.ts": schema, "sumak.config.ts": text })
  return { text: files["sumak.config.ts"]!, places }
}
const REFUSED = "#the-config-takes-the-sumak-instance"

describe("defineConfig({ dialect, driver, schema })", () => {
  it("takes the instance, as the examples of 0.3 wrote it", () => {
    const { text, places } = config(`import { Pool } from "pg"
import { defineConfig } from "sumak/cli"
import { pgDriver } from "sumak/drivers/pg"

import { schema } from "./src/schema.ts"

export default defineConfig({
  dialect: "pg",
  driver: () => pgDriver(new Pool({ connectionString: process.env.DATABASE_URL })),
  schema: () => schema,
})
`)
    expect(text).toBe(`import { Pool } from "pg"
import { defineConfig } from "sumak/cli"
import { pgDriver } from "sumak/drivers/pg"
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

import { schema } from "./src/schema.ts"

export default defineConfig({
  db: () =>
    sumak({
      dialect: pgDialect(),
      driver: pgDriver(new Pool({ connectionString: process.env.DATABASE_URL })),
      schema,
    }),
})
`)
    expect(places).toEqual([])
  })

  it("awaits what may be a promise and moves outFile", () => {
    const { text } = config(`import { defineConfig } from 'sumak/cli';

import { connect } from './src/connect.ts';

export default defineConfig({ outFile: './out.ts', schema: async () => (await import('./src/schema.ts')).schema, driver: connect, dialect: 'sqlite' });
`)
    expect(text).toBe(`import { defineConfig } from 'sumak/cli';
import { sumak } from 'sumak';
import { sqliteDialect } from 'sumak/sqlite';

import { connect } from './src/connect.ts';

export default defineConfig({ introspect: { outFile: './out.ts' }, db: async () => sumak({ dialect: sqliteDialect(), driver: await connect(), schema: (await import('./src/schema.ts')).schema }) });
`)
  })

  it("reads the property methods and keeps the other keys", () => {
    const { text } = config(`import { defineConfig } from "sumak/cli"
import { mysql2Driver } from "sumak/drivers/mysql2"
import { sumak } from "sumak"
import { schema } from "./src/schema"

export default defineConfig({
  namespace: "shop",
  dialect: "mysql",
  driver() {
    return mysql2Driver(pool)
  },
  outFile: "out.ts",
  schema: () => schema,
})
`)
    expect(text).toBe(`import { defineConfig } from "sumak/cli"
import { mysql2Driver } from "sumak/drivers/mysql2"
import { sumak } from "sumak"
import { mysqlDialect } from "sumak/mysql"
import { schema } from "./src/schema"

export default defineConfig({
  namespace: "shop",
  db: () =>
    sumak({
      dialect: mysqlDialect(),
      driver: mysql2Driver(pool),
      schema,
    }),
  introspect: { outFile: "out.ts" },
})
`)
  })

  it.each([
    ["a schema it cannot follow", `dialect: "pg", driver, schema: () => elsewhere`],
    ["a dialect that is not a text", `dialect: name, driver, schema: () => schema`],
    ["a driver with a body", `dialect: "pg", driver() { log(); return x }, schema: () => schema`],
    ["a comment that would be lost", `dialect: "pg", /* direct */ driver, schema: () => schema`],
    ["a spread", `...base, dialect: "pg", driver, schema: () => schema`],
  ])("reports %s", (_, options) => {
    const text = `import { defineConfig } from "sumak/cli"
import { schema } from "./src/schema.ts"
export default defineConfig({ ${options} })
`
    const result = config(text)
    expect(result.text).toBe(text)
    expect(result.places).toEqual([`sumak.config.ts:3 ${REFUSED}`])
  })

  it("reports a schema() that gives the instance", () => {
    const { files, places } = rewrite({
      "db.ts": `import { sumak } from "sumak"\nexport const db = sumak({ dialect, schema })\n`,
      "sumak.config.ts": `import { defineConfig } from "sumak/cli"
import { db } from "./db.ts"
export default defineConfig({ dialect: "pg", driver, schema: () => db })
`,
    })
    expect(files["sumak.config.ts"]).toContain("schema: () => db")
    expect(places).toEqual([`sumak.config.ts:3 ${REFUSED}`])
  })
})
