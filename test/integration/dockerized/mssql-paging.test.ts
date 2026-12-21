import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { placeholder } from "../../../src/builder/compiled.ts"
import { mssqlDialect } from "../../../src/dialect/mssql.ts"
import { mssqlDriver } from "../../../src/drivers/mssql.ts"
import { InvalidArgumentError } from "../../../src/errors.ts"
import { integer } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"

const schema = defineSchema({
  tables: { paging_rows: { id: integer().notNull(), kind: integer().notNull() } },
})

let pool: any

const open = () =>
  sumak({ dialect: mssqlDialect(), driver: mssqlDriver(pool, { types: pool.types }), schema })

beforeAll(async () => {
  if (!enabled) return
  const mssql = (await import("mssql" as string)).default as any
  pool = new mssql.ConnectionPool({
    server: "127.0.0.1",
    port: Number(env?.LIVE_MSSQL_PORT ?? 1434),
    user: "SA",
    password: "SumakTest1!",
    database: "master",
    options: { trustServerCertificate: true, encrypt: false },
  })
  await pool.connect()
  pool.types = mssql
  await pool.request().query("DROP TABLE IF EXISTS paging_rows")
  await pool.request().query("CREATE TABLE paging_rows (id int NOT NULL, kind int NOT NULL)")
  await pool
    .request()
    .query("INSERT INTO paging_rows (id, kind) VALUES (1, 1), (2, 1), (3, 2), (4, 2), (5, 2)")
})

afterAll(async () => {
  if (!enabled) return
  await pool.request().query("DROP TABLE IF EXISTS paging_rows")
  await pool.close()
})

describe.runIf(enabled)("bound limits on a live SQL Server", () => {
  const ids = (rows: { id: number }[]) => rows.map((r) => r.id)

  it("limit, offset, both and first()", async () => {
    const rows = open().selectFrom("paging_rows").select("id").orderBy("id")
    expect(ids(await rows.limit(2).many())).toEqual([1, 2])
    expect(ids(await rows.limit(2).offset(0).many())).toEqual([1, 2])
    expect(ids(await rows.limit(2).offset(3).many())).toEqual([4, 5])
    expect(ids(await rows.offset(0).many())).toEqual([1, 2, 3, 4, 5])
    expect(
      ids(
        await rows
          .limit(2 ** 40)
          .offset(4)
          .many(),
      ),
    ).toEqual([5])
    expect(await rows.first()).toEqual({ id: 1 })
  })
})

describe.runIf(enabled)("a limit of 0 on a live SQL Server", () => {
  it.each([0, 2])("with an offset of %i returns no rows", async (offset) => {
    const rows = await open()
      .selectFrom("paging_rows")
      .select("id")
      .orderBy("id")
      .limit(0)
      .offset(offset)
      .many()
    expect(rows).toEqual([])
  })

  it("is refused by the server as a parameter of FETCH NEXT, and by sumak before it", async () => {
    const rows = open().selectFrom("paging_rows").select("id").orderBy("id")
    await expect(
      pool
        .request()
        .input("p0", 0)
        .query("SELECT id FROM paging_rows ORDER BY id OFFSET 1 ROWS FETCH NEXT @p0 ROWS ONLY"),
    ).rejects.toMatchObject({ number: 10744 })
    const page = rows.limit(placeholder("n")).offset(1).toCompiled<{ n: number }>()
    await expect(page.many({ n: 2 })).resolves.toEqual([{ id: 2 }, { id: 3 }])
    await expect(page.many({ n: 0 })).rejects.toBeInstanceOf(InvalidArgumentError)
  })

  it("on a set operation returns no rows", async () => {
    const db = open()
    const low = db
      .selectFrom("paging_rows")
      .select("id")
      .where(({ paging_rows: r }) => r.id.lt(3))
    const high = db
      .selectFrom("paging_rows")
      .select("id")
      .where(({ paging_rows: r }) => r.id.gt(3))
    await expect(low.union(high).orderBy("id").limit(0).many()).resolves.toEqual([])
    await expect(low.union(high).orderBy("id").limit(0).offset(1).many()).resolves.toEqual([])
    await expect(low.union(high).orderBy("id").limit(2).offset(1).many()).resolves.toEqual([
      { id: 2 },
      { id: 4 },
    ])
  })
})
