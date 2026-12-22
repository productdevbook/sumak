import assert from "node:assert/strict"

import type { Driver } from "../../src/driver/types.ts"
import type { SqliteDriverOptions } from "../../src/drivers/sqlite.ts"
import { bigint, integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sqliteDialect } from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"

interface Client {
  prepare(sql: string): unknown
  exec(sql: string): unknown
  close(): unknown
}

const schema = defineSchema({
  tables: {
    authors: { id: integer().primaryKey(), name: text(), big: bigint() },
    books: { id: integer().primaryKey(), author: integer() },
  },
})

/**
 * What a driver for an SQLite client built into the runtime does beyond the contract. It imports no
 * test runner, because `bun:sqlite` is only there under `bun test`.
 */
export function sqliteChecks<Db extends Client>(
  create: () => Db,
  adapt: (db: Db, options?: SqliteDriverOptions<Db>) => Driver,
): { readonly name: string; readonly run: () => Promise<void> }[] {
  const checks: { name: string; run: () => Promise<void> }[] = []
  const check = (
    name: string,
    body: (given: {
      raw: Db
      prepared: string[]
      open: (options?: SqliteDriverOptions<Db>) => Driver
    }) => Promise<void>,
  ): void => {
    const run = async (): Promise<void> => {
      const raw = create()
      raw.exec("CREATE TABLE authors (id INTEGER PRIMARY KEY, name TEXT, big INTEGER)")
      raw.exec(
        "CREATE TABLE books (id INTEGER PRIMARY KEY, author INTEGER REFERENCES authors (id))",
      )
      const prepared: string[] = []
      let closed = false
      const counted = new Proxy(raw, {
        get(target, key) {
          const value = Reflect.get(target, key, target) as unknown
          if (typeof value !== "function") return value
          return (...args: unknown[]) => {
            if (key === "prepare") prepared.push(String(args[0]))
            if (key === "close") closed = true
            return Reflect.apply(value, target, args) as unknown
          }
        },
      })
      try {
        await body({ raw, prepared, open: (options) => adapt(counted, options) })
      } finally {
        if (!closed) raw.close()
      }
    }
    checks.push({ name, run })
  }
  const using = (driver: Driver) => sumak({ dialect: sqliteDialect(), driver, schema })
  const exact = { hints: { bigint: true } } as const

  check("reads an integer past 2^53 exactly where the column is a bigint", async ({ open }) => {
    const db = using(open())
    const big = 9007199254740993n
    await db.insertInto("authors").values({ id: 1, big }).exec()
    assert.deepEqual(await db.selectFrom("authors").select("id", "big").many(), [{ id: 1, big }])
    for await (const row of db.selectFrom("authors").select("id", "big").stream()) {
      assert.deepEqual(row, { id: 1, big })
    }
  })

  check("keeps an insertId past 2^53", async ({ open }) => {
    const sql = "INSERT INTO authors (id) VALUES (9007199254740993)"
    assert.deepEqual(await open().execute(sql, []), { affected: 1, insertId: 9007199254740993n })
  })

  check("gives plain objects", async ({ open }) => {
    const driver = open()
    const rows = await driver.query("SELECT 1 AS n", [])
    assert.equal(Object.getPrototypeOf(rows[0]), Object.prototype)
    for await (const row of driver.stream!("SELECT 1 AS n", [])) {
      assert.equal(Object.getPrototypeOf(row), Object.prototype)
    }
  })

  check("counts rows of writes only", async ({ open }) => {
    const driver = open()
    const two = "INSERT INTO authors (id) VALUES (1), (2)"
    assert.deepEqual(await driver.execute(two, []), { affected: 2, insertId: 2 })
    for (const sql of ["CREATE TABLE more (n INTEGER)", "BEGIN", "COMMIT", "DROP TABLE more"]) {
      assert.deepEqual(await driver.execute(sql, []), { affected: 0 }, sql)
    }
    const labelled = "/* label */ -- note\n UPDATE authors SET name = 'x'"
    assert.deepEqual(await driver.execute(labelled, []), { affected: 2 })
    const nested =
      "WITH one AS (SELECT 1 AS id) DELETE FROM authors WHERE id IN (SELECT id FROM one)"
    assert.deepEqual(await driver.execute(nested, []), { affected: 1 })
  })

  check("counts the rows of the statement, not of its triggers", async ({ open, raw }) => {
    raw.exec(
      "CREATE TRIGGER noted AFTER UPDATE ON authors BEGIN INSERT INTO books (id) VALUES (new.id); END",
    )
    const driver = open()
    await driver.execute("INSERT INTO authors (id) VALUES (1), (2)", [])
    assert.deepEqual(await driver.execute("UPDATE authors SET name = 'x'", []), { affected: 2 })
    assert.deepEqual(await driver.query("SELECT count(*) AS n FROM books", []), [{ n: 2 }])
    const none = "UPDATE authors SET name = 'y' WHERE id = 9"
    assert.deepEqual(await driver.execute(none, []), { affected: 0 })
  })

  check("counts a write with RETURNING, and nothing for a read", async ({ open }) => {
    const driver = open()
    const three = "INSERT INTO authors (id) VALUES (1), (2), (3)"
    assert.equal((await driver.execute(three, [])).affected, 3)
    for (const sql of ["WITH one AS (SELECT 1 AS id) SELECT id FROM one", "PRAGMA user_version"]) {
      assert.deepEqual(await driver.execute(sql, []), { affected: 0 }, sql)
    }
    const returning = "INSERT INTO authors (id) VALUES (7) RETURNING id"
    assert.deepEqual(await driver.execute(returning, []), { affected: 1, insertId: 7 })
    const all = "UPDATE authors SET name = 'x' RETURNING id"
    assert.deepEqual(await driver.execute(all, []), { affected: 4 })
  })

  check("stores bytes of length 0 as bytes", async ({ open }) => {
    const driver = open()
    const add = "INSERT INTO authors (id, name) VALUES (?, ?)"
    await driver.execute(add, [1, new Uint8Array(0)])
    await driver.execute(add, [2, new Uint8Array(new ArrayBuffer(0))])
    const rows = await driver.query("SELECT typeof(name) AS kind, name FROM authors", [])
    assert.equal(rows.length, 2)
    for (const { kind, name } of rows) {
      assert.equal(kind, "blob")
      assert.ok(name instanceof Uint8Array && name.length === 0)
    }
  })

  check("stores a bigint of 64 bits and refuses a longer one", async ({ open }) => {
    const driver = open()
    const add = "INSERT INTO authors (id, big) VALUES (?, ?)"
    const big = 9223372036854775807n
    await driver.execute(add, [1, big])
    await assert.rejects(driver.execute(add, [2, big + 1n]), /does not fit/)
    const change = "UPDATE authors SET big = ?"
    await assert.rejects(driver.execute(change, [2n ** 64n]), /does not fit/)
    await assert.rejects(driver.query(`${change} RETURNING id`, [2n ** 64n]), /does not fit/)
    assert.deepEqual(await driver.query("SELECT big FROM authors", [], exact), [{ big }])
  })

  check("an aborted signal stops a stream and frees its statement", async ({ open }) => {
    const driver = open()
    await driver.execute("INSERT INTO authors (id) VALUES (1), (2), (3)", [])
    const controller = new AbortController()
    const { signal } = controller
    const seen: unknown[] = []
    const reading = async () => {
      for await (const { id } of driver.stream!("SELECT id FROM authors", [], { signal })) {
        seen.push(id)
        if (seen.length === 2) controller.abort()
      }
    }
    await assert.rejects(reading(), { name: "AbortError" })
    assert.deepEqual(seen, [1, 2])
    await assert.rejects(driver.execute("DELETE FROM authors", [], { signal }), {
      name: "AbortError",
    })
    assert.deepEqual(await driver.query("SELECT count(*) AS n FROM authors", []), [{ n: 3 }])
    // SQLite refuses this while a statement still reads.
    await driver.execute("DROP TABLE authors", [])
  })

  check("runs a statement without rows through query() and stream()", async ({ open }) => {
    const driver = open()
    assert.deepEqual(await driver.query("INSERT INTO authors (id) VALUES (1)", []), [])
    for await (const row of driver.stream!("INSERT INTO authors (id) VALUES (2)", [])) {
      assert.fail(`a row: ${JSON.stringify(row)}`)
    }
    assert.deepEqual(await driver.query("SELECT count(*) AS n FROM authors", []), [{ n: 2 }])
  })

  check("prepares a text once, up to the size of the cache", async ({ open, prepared }) => {
    const driver = open({ statementCache: 2 })
    for (const n of [1, 2, 1, 3, 1, 2]) await driver.query(`SELECT ${n} AS n`, [])
    assert.deepEqual(
      prepared,
      [1, 2, 3, 2].map((n) => `SELECT ${n} AS n`),
    )
  })

  check("keeps exact and rounded reads of a text apart", async ({ open, prepared }) => {
    const driver = open()
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await driver.query("SELECT 7 AS n", []), [{ n: 7 }])
      const rows = await driver.query("SELECT 9007199254740993 AS n, 7 AS small", [], exact)
      assert.deepEqual(rows, [{ n: 9007199254740993n, small: 7 }])
    }
    assert.equal(prepared.length, 2)
  })

  check("keeps no statement with statementCache: 0", async ({ open, prepared }) => {
    const driver = open({ statementCache: 0 })
    for (let i = 0; i < 3; i++)
      assert.deepEqual(await driver.query("SELECT 1 AS n", []), [{ n: 1 }])
    assert.equal(prepared.length, 3)
    assert.throws(() => open({ statementCache: -1 }), /statementCache/)
  })

  check("reads a column added after the first read", async ({ open, raw }) => {
    const driver = open()
    await driver.execute("INSERT INTO books VALUES (1, NULL)", [])
    const read = () => driver.query("SELECT * FROM books", [])
    assert.deepEqual(await read(), [{ id: 1, author: null }])
    raw.exec("ALTER TABLE books ADD COLUMN title TEXT DEFAULT 't'")
    assert.deepEqual(await read(), [{ id: 1, author: null, title: "t" }])
  })

  check("streams the same text twice at once, beside other statements", async ({ open }) => {
    const driver = open()
    await driver.execute("INSERT INTO authors (id) VALUES (1), (2), (3)", [])
    const read = "SELECT id FROM authors ORDER BY id"
    const other = driver.stream!(read, [])[Symbol.asyncIterator]()
    const seen: unknown[] = []
    for await (const row of driver.stream!(read, [])) {
      seen.push(row.id)
      assert.deepEqual((await other.next()).value, row)
      await driver.execute("UPDATE authors SET name = 'read' WHERE id = ?", [row.id])
      assert.equal((await driver.query(read, [])).length, 3)
      if (seen.length === 2) break
    }
    await other.return?.()
    assert.deepEqual(seen, [1, 2])
    const named = "SELECT count(*) AS n FROM authors WHERE name = 'read'"
    assert.deepEqual(await driver.query(named, []), [{ n: 2 }])
  })

  check("enforces foreign keys unless told not to", async ({ open, raw }) => {
    raw.exec("PRAGMA foreign_keys = OFF")
    const orphan = (driver: Driver, id: number) =>
      using(driver).insertInto("books").values({ id, author: 99 }).exec()
    await assert.rejects(orphan(open(), 1), { name: "DbError", kind: "foreignKey" })
    assert.equal((await orphan(open({ foreignKeys: false }), 2)).affected, 1)
  })

  check("runs init once, and again after it failed", async ({ open, prepared }) => {
    const seen: number[] = []
    const driver = open({
      init(db) {
        seen.push(prepared.length)
        if (seen.length === 1) throw new Error("not yet")
        db.exec("CREATE TEMP TABLE marks (n INTEGER)")
      },
    })
    await assert.rejects(driver.query("SELECT 1", []), /not yet/)
    const read = () => driver.query("SELECT count(*) AS n FROM marks", [])
    assert.deepEqual(await Promise.all([read(), read()]), [[{ n: 0 }], [{ n: 0 }]])
    assert.deepEqual(seen, [0, 0])
  })

  check("a failed statement is told by its kind and columns", async ({ open }) => {
    const db = using(open())
    const add = () => db.insertInto("authors").values({ id: 1 }).exec()
    await add()
    await assert.rejects(add(), {
      name: "DbError",
      kind: "unique",
      table: "authors",
      columns: ["id"],
    })
    assert.equal(
      (await add().catch((error: { cause: unknown }) => error.cause)) instanceof Error,
      true,
    )
  })

  check("db.close() closes the database", async ({ open, raw }) => {
    const db = using(open())
    await db.selectFrom("authors").select("id").many()
    await db.close()
    assert.throws(() => raw.exec("SELECT 1"))
  })

  return checks
}
