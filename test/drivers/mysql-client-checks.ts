import assert from "node:assert/strict"

import type { Driver } from "../../src/driver/types.ts"
import { mysqlDialect } from "../../src/mysql.ts"
import {
  bigint,
  bigserial,
  boolean,
  bytea,
  date,
  integer,
  json,
  numeric,
  text,
  timestamp,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { inIstanbul } from "./pg-client-checks.ts"
import type { OpenPgClient } from "./pg-client-checks.ts"

const schema = defineSchema({
  tables: {
    client_values: {
      id: integer().primaryKey(),
      big: bigint(),
      amount: numeric(20, 4),
      ok: boolean(),
      data: json(),
      raw: bytea(),
      local: timestamp(),
      at: timestamp(),
      day: date(),
    },
    client_ids: { id: bigserial().primaryKey(), note: text() },
  },
})

const connect = (driver: Driver) => sumak({ dialect: mysqlDialect(), driver, schema })

/** What any MySQL client has to give back of what was stored. It imports no test runner. */
export function mysqlClientChecks(
  open: OpenPgClient,
): { readonly name: string; readonly run: () => Promise<void> }[] {
  const using = async (
    body: (db: ReturnType<typeof connect>, driver: Driver) => Promise<void>,
    options?: Parameters<OpenPgClient>[0],
  ): Promise<void> => {
    const { driver, close } = await open(options)
    try {
      await driver.execute("DROP TABLE IF EXISTS client_values, client_ids", [])
      await driver.execute(
        "CREATE TABLE client_values (id int PRIMARY KEY, big bigint, amount decimal(20, 4), ok tinyint(1), data json, raw blob, local datetime(3), at timestamp(3) NULL, day date)",
        [],
      )
      await driver.execute(
        "CREATE TABLE client_ids (id bigint AUTO_INCREMENT PRIMARY KEY, note text)",
        [],
      )
      await body(connect(driver), driver)
    } finally {
      await close()
    }
  }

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
              data: { a: [1, "two", null], b: 'it\'s "x" \\' },
              raw: new Uint8Array([0, 92, 120, 255]),
              local: new Date("2024-01-01T00:30:00.000Z"),
              at: new Date("2024-06-01T21:30:00.123Z"),
              day: "2024-01-01",
            }
            await db.insertInto("client_values").values(given).exec()
            const all = db.selectFrom("client_values").selectAll()
            const prepared = all.where(({ client_values: t }) => t.id.eq(1))
            for (const read of [all, prepared]) {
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
      name: "a json document that is itself a string, a number, true or null comes back as given",
      run: () =>
        using(async (db) => {
          const given = ["text", '"quoted"', "\\x01", 5, true, [], {}]
          await db
            .insertInto("client_values")
            .values(given.map((data, id) => ({ id, data })))
            .exec()
          const stored = await db.selectFrom("client_values").select("data").orderBy("id").many()
          assert.deepEqual(
            stored.map((row) => row.data),
            given,
          )
        }),
    },
    {
      name: "an insert returns its id, also above the integers a number holds",
      run: () =>
        using(async (_db, driver) => {
          const add = (id: string | null) =>
            driver.execute("INSERT INTO client_ids (id, note) VALUES (?, ?)", [id, "a"])
          assert.deepEqual(await add(null), { affected: 1, insertId: 1 })
          await add("9007199254740993")
          assert.deepEqual(await add(null), { affected: 1, insertId: 9007199254740994n })
          const update = driver.execute("UPDATE client_ids SET note = ?", ["b"])
          assert.deepEqual(await update, { affected: 3 })
        }),
    },
    {
      name: "init runs once on each connection, before its first statement",
      async run() {
        let calls = 0
        const read = async (on: Pick<Driver, "query">) =>
          (await on.query("SELECT @sumak_test_init AS v", []))[0]!.v
        await using(
          async (_db, driver) => {
            const four = await Promise.all([read(driver), read(driver), read(driver), read(driver)])
            assert.deepEqual(four, Array(4).fill("ready"))
            assert.equal(await driver.transaction!(read, {}), "ready")
            assert.equal(await driver.pin!(read, {}), "ready")
            assert.ok(calls >= 1 && calls <= 2, `init ran ${calls} times`)
          },
          {
            init(connection) {
              calls++
              return connection.unsafe("SET @sumak_test_init = 'ready'")
            },
          },
        )
      },
    },
  ]
}
