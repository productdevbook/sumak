import assert from "node:assert/strict"

import type { Driver } from "../../src/driver/types.ts"
import { AbortError } from "../../src/driver/types.ts"
import { DbError } from "../../src/errors.ts"
import { pgDialect } from "../../src/pg.ts"
import {
  bigint,
  boolean,
  bytea,
  date,
  integer,
  json,
  jsonb,
  numeric,
  real,
  text,
  timestamp,
  timestamptz,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    client_rows: { id: integer().primaryKey(), note: text() },
    client_values: {
      id: integer().primaryKey(),
      big: bigint(),
      amount: numeric(20, 4),
      ok: boolean(),
      ratio: real(),
      data: jsonb(),
      plain: json(),
      raw: bytea(),
      local: timestamp(),
      at: timestamptz(),
      day: date(),
      ints: integer().array(),
      grid: integer().array(2),
      tags: text().array(),
      days: date().array(),
    },
  },
})

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process!.env

/** Runs `run` with the process in a time zone that is not UTC. */
export async function inIstanbul<T>(run: () => Promise<T>): Promise<T> {
  const zone = env.TZ
  env.TZ = "Europe/Istanbul"
  try {
    assert.equal(new Date(2024, 0, 1).getTimezoneOffset(), -180)
    return await run()
  } finally {
    if (zone === undefined) delete env.TZ
    else env.TZ = zone
  }
}

/** How a test opens its client: on a database of its own, with two connections at most. */
export type OpenPgClient = (options?: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  init?(connection: any): unknown
}) => Promise<{ readonly driver: Driver; close(): Promise<void> }>

interface Check {
  readonly name: string
  readonly run: () => Promise<void>
}

const connect = (driver: Driver) => sumak({ dialect: pgDialect(), driver, schema })

const usingOf =
  (open: OpenPgClient) =>
  async (
    body: (db: ReturnType<typeof connect>, driver: Driver) => Promise<void>,
    options?: Parameters<OpenPgClient>[0],
  ): Promise<void> => {
    const { driver, close } = await open(options)
    try {
      await driver.execute("DROP TABLE IF EXISTS client_rows, client_values", [])
      await driver.execute("CREATE TABLE client_rows (id int PRIMARY KEY, note text)", [])
      await driver.execute(
        "CREATE TABLE client_values (id int PRIMARY KEY, big int8, amount numeric(20, 4), ok boolean, ratio real, data jsonb, plain json, raw bytea, local timestamp, at timestamptz, day date, ints int[], grid int[], tags text[], days date[])",
        [],
      )
      await body(connect(driver), driver)
    } finally {
      await close()
    }
  }

/** What any PostgreSQL client has to give back of what was stored. It imports no test runner. */
export function pgValueChecks(open: OpenPgClient): Check[] {
  const using = usingOf(open)
  return [
    {
      name: "every column decodes to its type, in the time zone of Istanbul too",
      run: () =>
        inIstanbul(() =>
          using(async (db) => {
            const given = {
              id: 1,
              big: 9007199254740993n,
              amount: "1234567890123456.7890",
              ok: false,
              ratio: 1.1,
              data: { a: [1, "two", null], b: 'it\'s "x" \\' },
              plain: { deep: { list: [[1], []] } },
              raw: new Uint8Array([0, 92, 120, 255]),
              local: new Date("2024-01-01T00:30:00.000Z"),
              at: new Date("2024-06-01T21:30:00.123Z"),
              day: "2024-01-01",
              ints: [1, -2, 3],
              grid: [
                [1, 2],
                [3, 4],
              ],
              tags: ["", "NULL", 'a,"b"', "{\\}"],
              days: ["2024-01-01", "2024-07-01"],
            }
            await db.insertInto("client_values").values(given).exec()
            const all = db.selectFrom("client_values").selectAll()
            // A client may read a statement with parameters, or one it ran before, in binary.
            for (const read of [all, all, all.where(({ client_values: t }) => t.id.eq(1))]) {
              const [row] = await read.many()
              assert.deepEqual({ ...row!, raw: new Uint8Array(row!.raw!) }, given)
            }
            const found = db
              .selectFrom("client_values")
              .select("id")
              .where(({ client_values: t }) => t.day.eq(given.day))
              .where(({ client_values: t }) => t.local.eq(given.local))
              .where(({ client_values: t }) => t.at.eq(given.at))
              .where(({ client_values: t }) => t.big.eq(given.big))
            assert.equal((await found.many()).length, 1)
          }),
        ),
    },
    {
      name: "a NULL inside an int[] stays one, with parameters and without",
      run: () =>
        using(async (db, driver) => {
          await driver.execute("INSERT INTO client_values (id, ints) VALUES (1, '{1,NULL,3}')", [])
          const all = db.selectFrom("client_values").select("ints")
          for (const read of [all, all, all.where(({ client_values: t }) => t.id.eq(1))]) {
            assert.deepEqual(await read.many(), [{ ints: [1, null, 3] }])
          }
        }),
    },
    {
      name: "a json document that is itself a string, a number, true or null comes back as given",
      run: () =>
        using(async (db) => {
          const given = ["text", '"quoted"', "\\x01", 5, true, [], {}]
          await db
            .insertInto("client_values")
            .values(given.map((data, id) => ({ id, data, plain: data })))
            .exec()
          const stored = await db
            .selectFrom("client_values")
            .select("data", "plain")
            .orderBy("id")
            .many()
          for (const column of ["data", "plain"] as const) {
            assert.deepEqual(
              stored.map((row) => row[column]),
              given,
            )
          }
        }),
    },
  ]
}

/** What a pooled PostgreSQL client does beyond the contract. It imports no test runner. */
export function pgClientChecks(open: OpenPgClient): Check[] {
  const using = usingOf(open)
  const ids = async (db: ReturnType<typeof connect>): Promise<number[]> => {
    const stored = await db.selectFrom("client_rows").select("id").orderBy("id").many()
    return stored.map((row) => row.id)
  }
  const rows = async function* (count: number, then?: Error) {
    for (let id = 1; id <= count; id++) yield { id, note: `row ${id}` }
    if (then) throw then
  }

  return [
    ...pgValueChecks(open),
    {
      name: "a transaction goes on after a savepoint undid a failed statement",
      run: () =>
        using(async (db) => {
          await db.transaction(async (trx) => {
            const add = (on: typeof trx, id: number) =>
              on.insertInto("client_rows").values({ id }).exec()
            await add(trx, 1)
            const twice = trx.transaction((inner) => add(inner as typeof trx, 1))
            await assert.rejects(twice, (error) => error instanceof DbError)
            await add(trx, 2)
          })
          assert.deepEqual(await ids(db), [1, 2])
        }),
    },
    {
      name: "copyInto() writes 10,000 rows, and none when the source throws at row 5,000",
      run: () =>
        using(async (db) => {
          const broken = new Error("file is gone")
          await assert.rejects(db.copyInto("client_rows", rows(5000, broken)), (e) => e === broken)
          assert.deepEqual(await ids(db), [])
          assert.deepEqual(await db.copyInto("client_rows", rows(10_000)), {
            rows: 10_000,
            method: "copy",
          })
          assert.equal((await ids(db)).length, 10_000)
        }),
    },
    {
      name: "a copy that is aborted stores nothing, and the pool goes on",
      run: () =>
        using(async (db) => {
          const controller = new AbortController()
          const source = async function* () {
            yield* rows(5000)
            controller.abort()
            await new Promise(() => {})
          }
          const copy = db.copyInto("client_rows", source(), { signal: controller.signal })
          await assert.rejects(copy, (error) => error instanceof AbortError)
          assert.deepEqual(await Promise.all([ids(db), ids(db), ids(db)]), [[], [], []])
        }),
    },
    {
      name: "init runs once on each connection, before its first statement",
      async run() {
        let calls = 0
        const read = async (on: Pick<Driver, "query">) =>
          (await on.query("SELECT current_setting('application_name') AS v", []))[0]!.v
        await using(
          async (_db, driver) => {
            const four = await Promise.all([read(driver), read(driver), read(driver), read(driver)])
            assert.deepEqual(four, Array(4).fill("sumak_init"))
            assert.equal(await driver.transaction!(read, {}), "sumak_init")
            assert.equal(await driver.pin!(read, {}), "sumak_init")
            assert.ok(calls >= 1 && calls <= 2, `init ran ${calls} times`)
          },
          {
            init(connection) {
              calls++
              return connection.unsafe("SET application_name = 'sumak_init'")
            },
          },
        )
      },
    },
  ]
}
