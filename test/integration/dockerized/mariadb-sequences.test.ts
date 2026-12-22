import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { compileDDL, ddl } from "../../../src/ddl.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"
import { liveMariadbDialect, livePorts } from "../../helpers/live-server.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"

const DATABASE = "sumak_mariadb_sequences"

describe.skipIf(!enabled)("sequences on MariaDB", () => {
  const db = sumak({ dialect: liveMariadbDialect(), schema: defineSchema({ tables: {} }) })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let connection: any

  const run = (node: Parameters<typeof compileDDL>[1]) => connection.query(compileDDL(db, node).sql)
  const next = async (name: string): Promise<number> => {
    const [rows] = await connection.query(`SELECT NEXT VALUE FOR ${name} AS v`)
    return Number(rows[0].v)
  }

  beforeAll(async () => {
    const mysql2 = (await import("mysql2/promise" as string)) as {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      createConnection: (config: unknown) => Promise<any>
    }
    connection = await mysql2.createConnection({
      host: "127.0.0.1",
      port: livePorts.mariadb,
      user: "root",
      password: "sumak",
    })
    await connection.query(`DROP DATABASE IF EXISTS ${DATABASE}`)
    await connection.query(`CREATE DATABASE ${DATABASE}`)
    await connection.query(`USE ${DATABASE}`)
  })

  afterAll(async () => {
    await connection?.query(`DROP DATABASE IF EXISTS ${DATABASE}`)
    await connection?.end()
  })

  it("CREATE, ALTER and DROP change the numbers the server hands out", async () => {
    const create = ddl(db)
      .createSequence("order_no")
      .ifNotExists()
      .increment(2)
      .minValue(1)
      .maxValue(5000)
      .start(1000)
      .cache(10)
      .noCycle()
      .build()
    await run(create)
    await run(create)
    expect(await next("order_no")).toBe(1000)
    expect(await next("order_no")).toBe(1002)

    await run(
      ddl(db).alterSequence("order_no").increment(5).restartWith(2000).noCache().cycle().build(),
    )
    expect(await next("order_no")).toBe(2000)
    expect(await next("order_no")).toBe(2005)

    await run(ddl(db).dropSequence("order_no").build())
    await run(ddl(db).dropSequence("order_no").ifExists().build())
    await run(ddl(db).alterSequence("order_no").ifExists().restart().build())
    await expect(next("order_no")).rejects.toThrow()
  })

  it("accepts the bounds without a limit", async () => {
    await run(ddl(db).createSequence("free").noMinValue().noMaxValue().build())
    expect(await next("free")).toBe(1)
    await run(ddl(db).dropSequence("free").build())
  })
})
