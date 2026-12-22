import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver } from "../../src/driver/types.ts"
import { introspectPg } from "../../src/introspect/pg.ts"
import { MigrationChecksumError, MigrationHistoryError } from "../../src/migrate/file-errors.ts"
import { parseFiles, sumText } from "../../src/migrate/files.ts"
import type { MigrationFile } from "../../src/migrate/files.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { createMigrator } from "../../src/migrate/migrator.ts"
import type { MigratorOptions } from "../../src/migrate/migrator.ts"
import { MigrationRequiresDriverError, MigrationStepError } from "../../src/migrate/runner.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver, pgliteStatements } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite
let log: string[]

beforeEach(async () => {
  pg = await sharedPglite()
  log = []
})

const recorded = (inner: Driver): Driver => ({
  ...inner,
  query(sql, params, options) {
    log.push(sql)
    return inner.query(sql, params, options)
  },
  execute(sql, params, options) {
    log.push(sql)
    return inner.execute(sql, params, options)
  },
})

const instance = () =>
  sumak({
    dialect: pgDialect(),
    driver: recorded(pgliteStatements(pg)),
    schema: defineSchema({ tables: {} }),
  })

const migrator = (files: MigrationFile[], options: Omit<MigratorOptions, "files"> = {}) =>
  createMigrator(instance(), { files, ...options })

const statements = (...sql: string[]): string =>
  sql.map((s) => `-- sumak:statement\n${s};\n`).join("")

const [A, B, C] = ["20261218143000", "20261218143001", "20261218143002"]
const a = { name: `${A}_a.sql`, sql: statements("CREATE TABLE mg_a (id int)") }
const b = { name: `${B}_b.sql`, sql: statements("CREATE TABLE mg_b (id int)") }
const c = { name: `${C}_c.sql`, sql: statements("CREATE TABLE mg_c (id int)") }

const rows = async () =>
  (
    await pg.query<Record<string, unknown>>(
      "SELECT id, name, checksum, statements_applied AS done, applied_at IS NOT NULL AS complete, duration_ms >= 0 AS timed FROM sumak_migrations ORDER BY id",
    )
  ).rows
const tables = async (): Promise<string[]> =>
  (
    await pg.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    )
  ).rows.map((r) => r.tablename)

describe("the history table", () => {
  it("has these columns, and a row for each file", async () => {
    await migrator([a]).up()
    const columns = await pg.query<{ c: string }>(
      "SELECT column_name || ' ' || udt_name || COALESCE('(' || character_maximum_length || ')', '') || ' ' || is_nullable AS c FROM information_schema.columns WHERE table_name = 'sumak_migrations' ORDER BY ordinal_position",
    )
    expect(columns.rows.map((r) => r.c)).toEqual([
      "id varchar(14) NO",
      "name varchar(255) NO",
      "checksum varchar(80) NO",
      "statements_applied int4 NO",
      "applied_at timestamptz YES",
      "duration_ms int4 YES",
    ])
    expect(await rows()).toEqual([
      {
        id: A,
        name: a.name,
        checksum: (await parseFiles([a]))[0]!.checksum,
        done: 1,
        complete: true,
        timed: true,
      },
    ])
  })

  it("is not created when there is nothing to apply", async () => {
    expect(await migrator([]).up()).toEqual([])
    expect(await migrator([a]).status()).toEqual([{ id: A, status: "pending" }])
    expect(await migrator([a]).check()).toEqual([{ id: A, status: "pending" }])
    expect(await tables()).toEqual([])
  })

  it("is in no live schema, removal list or introspection", async () => {
    await migrator([a]).up()
    await pg.exec("ALTER TABLE sumak_migrations ENABLE ROW LEVEL SECURITY")
    await pg.exec("CREATE INDEX hist_name ON sumak_migrations (name)")
    const live = await readLiveSchema(
      instance(),
      defineSchema({ tables: {}, rls: {}, policies: [], functions: [], triggers: [] }),
    )
    expect(live.removals).toEqual(["table mg_a"])
    const found = await introspectPg(pgliteDriver(pg))
    expect(found.tables.map((t) => t.name)).toEqual(["mg_a"])
    expect(JSON.stringify(found)).not.toContain("sumak_migrations")
  })
})

describe("up()", () => {
  it("applies the files in id order, and nothing the second time", async () => {
    const up = () => migrator([c, a, b]).up()
    expect(await up()).toEqual([
      { id: A, status: "applied" },
      { id: B, status: "applied" },
      { id: C, status: "applied" },
    ])
    expect(log.filter((s) => s.includes("CREATE TABLE mg_"))).toEqual([
      "CREATE TABLE mg_a (id int)",
      "CREATE TABLE mg_b (id int)",
      "CREATE TABLE mg_c (id int)",
    ])
    expect(await up()).toEqual([])
    expect(await migrator([a, b, c]).status()).toEqual([
      { id: A, status: "applied" },
      { id: B, status: "applied" },
      { id: C, status: "applied" },
    ])
  })

  it("commits a file and its row together, each under the lock", async () => {
    await migrator([a, b]).up()
    const kinds = log.flatMap((s) => {
      if (/^(BEGIN|COMMIT)/.test(s)) return [s.split(" ")[0]]
      if (s.includes("pg_try_advisory_xact_lock")) return ["lock"]
      if (s.startsWith("CREATE TABLE mg_")) return ["file"]
      return s.startsWith("UPDATE") ? ["row"] : []
    })
    expect(kinds.join(" ")).toBe("BEGIN lock file row COMMIT BEGIN lock file row COMMIT")
  })

  it("applies each file once when two runs meet", async () => {
    const one = sumak({
      dialect: pgDialect(),
      driver: recorded(pgliteStatements(pg)),
      schema: defineSchema({ tables: {} }),
    })
    const [first, second] = [
      createMigrator(one, { files: [a, b] }),
      createMigrator(one, { files: [a, b] }),
    ]
    const results = await Promise.all([first.up(), second.up()])
    expect(
      results
        .flat()
        .map((r) => r.id)
        .sort(),
    ).toEqual([A, B])
    expect(log.filter((s) => s.startsWith("CREATE TABLE mg_"))).toHaveLength(2)
  })

  it("leaves nothing of a file that fails, and keeps the ones before it", async () => {
    const bad = { name: `${B}_bad.sql`, sql: statements("CREATE TABLE mg_b (id int)", "SELEC 1") }
    const error = await migrator([a, bad, c])
      .up()
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MigrationStepError)
    expect(error).toMatchObject({ file: bad.name, index: 1, total: 2, sql: "SELEC 1", applied: [] })
    expect((error as Error).message).toContain(`step 2/2 of ${bad.name} failed: SELEC 1`)
    expect(await tables()).toEqual(["mg_a", "sumak_migrations"])
    expect((await rows()).map((r) => r.id)).toEqual([A])
    expect((await migrator([a, bad, c]).status()).map((s) => s.status)).toEqual([
      "applied",
      "pending",
      "pending",
    ])
  })

  it("takes the lock and timeout options of a migration, and a lock of the caller once", async () => {
    await expect(migrator([a], { lock: false, lockTimeoutMs: 5 }).up()).rejects.toThrow(
      "lockTimeoutMs limits the wait",
    )

    const calls: string[] = []
    const lock = {
      acquire: () => void calls.push("acquire"),
      release: () => void calls.push("release"),
    }
    await migrator([a, b], { lock, ddlLockTimeoutMs: 5000 }).up()
    expect(calls).toEqual(["acquire", "release"])
    expect(log.some((s) => s.includes("advisory"))).toBe(false)
    expect(log.filter((s) => s === "SET LOCAL lock_timeout = '5000ms'")).toHaveLength(2)
  })

  it("runs the files and keeps the history in searchPath", async () => {
    await pg.exec("CREATE SCHEMA app")
    expect(await migrator([a], { searchPath: "app" }).up()).toHaveLength(1)
    expect(await migrator([a], { searchPath: "app" }).up()).toEqual([])
    const found = await pg.query<{ t: string }>(
      "SELECT schemaname || '.' || tablename AS t FROM pg_tables WHERE schemaname IN ('app', 'public') ORDER BY 1",
    )
    expect(found.rows.map((r) => r.t)).toEqual(["app.mg_a", "app.sumak_migrations"])
  })

  it("needs a driver", async () => {
    const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
    await expect(createMigrator(db, { files: [a] }).up()).rejects.toBeInstanceOf(
      MigrationRequiresDriverError,
    )
  })
})

describe("a file without a transaction", () => {
  const none = (...sql: string[]) => ({
    name: `${A}_none.sql`,
    sql: `-- sumak:transaction none\n${statements(...sql)}`,
  })
  const create = "CREATE TABLE mg_a (id int)"
  const index = "CREATE INDEX CONCURRENTLY mg_ix ON mg_a (id)"

  it("holds the session lock and runs what a transaction refuses", async () => {
    await migrator([none(create, index)]).up()
    expect(log.some((s) => s.startsWith("BEGIN"))).toBe(false)
    expect(log.some((s) => s.includes("pg_try_advisory_lock"))).toBe(true)
    expect(log.at(-1)).toContain("pg_advisory_unlock")
    expect(await rows()).toMatchObject([{ id: A, done: 2, complete: true }])
  })

  it("does not limit the lock wait of a concurrent build", async () => {
    await migrator([none(create, index)], { ddlLockTimeoutMs: 700 }).up()
    const at = log.indexOf(index)
    expect(log[at - 1]).toBe("SET lock_timeout = '0'")
    expect(log[at + 1]).toBe("SET lock_timeout = '700ms'")
  })

  it("records how far it came, and continues there after the statement was edited", async () => {
    const broken = none(create, "SELEC 1", "CREATE TABLE mg_b (id int)")
    await expect(migrator([broken]).up()).rejects.toMatchObject({ applied: [create], index: 1 })
    expect(await rows()).toMatchObject([{ id: A, done: 1, complete: false, timed: null }])
    const [failed] = await migrator([broken]).status()
    expect(failed).toMatchObject({ id: A, status: "failed" })
    expect(failed!.error!.message).toBe(
      `${broken.name} stopped after 1 of 3 statements; the next run continues with statement 2`,
    )

    log = []
    const fixed = none(create, "SELECT 1", "CREATE TABLE mg_b (id int)")
    expect(await migrator([fixed]).up()).toEqual([{ id: A, status: "applied" }])
    expect(log).not.toContain(create)
    expect(await tables()).toEqual(["mg_a", "mg_b", "sumak_migrations"])
    expect(await rows()).toMatchObject([
      { checksum: (await parseFiles([fixed]))[0]!.checksum, done: 3, complete: true },
    ])
    expect(await migrator([fixed]).status()).toEqual([{ id: A, status: "applied" }])
  })

  describe("a concurrent build that failed", () => {
    const unique = "CREATE UNIQUE INDEX CONCURRENTLY mg_ix ON mg_a (id)"
    const file = none(create, "INSERT INTO mg_a VALUES (1), (1)", unique)
    const drop = 'DROP INDEX CONCURRENTLY "mg_ix"'

    it("names the invalid index and the DROP to run, on the first run and the next", async () => {
      const failure = async (): Promise<MigrationStepError> => {
        const error = await migrator([file])
          .up()
          .catch((e: unknown) => e)
        expect(error).toBeInstanceOf(MigrationStepError)
        return error as MigrationStepError
      }
      const first = await failure()
      expect(first.invalidIndexes).toEqual(['"mg_ix"'])
      expect(first.message).toContain(`${drop} before running again, the index is INVALID`)

      await pg.query("DELETE FROM mg_a")
      const again = await failure()
      expect(String((again.cause as Error).message)).toContain("already exists")
      expect(again.message).toContain(`${drop} before running again`)

      await pg.query(drop)
      expect(await migrator([file]).up()).toEqual([{ id: A, status: "applied" }])
      const valid = await pg.query<{ v: boolean }>(
        "SELECT indisvalid AS v FROM pg_index WHERE indexrelid = 'mg_ix'::regclass",
      )
      expect(valid.rows).toEqual([{ v: true }])
    })

    it("adds the namespace of an index outside the search_path", async () => {
      const other = none(
        "CREATE SCHEMA mg_other",
        "CREATE TABLE mg_other.t (id int)",
        "INSERT INTO mg_other.t VALUES (1), (1)",
        "CREATE UNIQUE INDEX CONCURRENTLY mg_ix ON mg_other.t (id)",
      )
      await expect(migrator([other]).up()).rejects.toMatchObject({
        invalidIndexes: ['"mg_other"."mg_ix"'],
      })
    })

    it("leaves out an index that an earlier build left invalid", async () => {
      await pg.query("CREATE TABLE mg_b (id int)")
      await pg.query("INSERT INTO mg_b VALUES (1), (1)")
      await expect(
        pg.query("CREATE UNIQUE INDEX CONCURRENTLY mg_old ON mg_b (id)"),
      ).rejects.toThrow()
      const build = none('CREATE UNIQUE INDEX CONCURRENTLY "Mg Ix" ON public . mg_b (id)')
      await expect(migrator([build]).up()).rejects.toMatchObject({
        invalidIndexes: ['"Mg Ix"'],
      })
      const invalid = await pg.query(
        "SELECT 1 FROM pg_index WHERE NOT indisvalid AND indrelid = 'mg_b'::regclass",
      )
      expect(invalid.rows).toHaveLength(2)
    })

    it("a build that fails before it creates the index names none", async () => {
      const build = none(create, "CREATE INDEX CONCURRENTLY mg_ix ON mg_a (missing)")
      const error = await migrator([build])
        .up()
        .catch((e: unknown) => e)
      expect(error).toBeInstanceOf(MigrationStepError)
      expect(error).not.toHaveProperty("invalidIndexes")
    })

    it("a statement of another kind that fails has no invalidIndexes", async () => {
      const error = await migrator([none(create, "SELEC 1")])
        .up()
        .catch((e: unknown) => e)
      expect(error).not.toHaveProperty("invalidIndexes")
      expect(log.some((s) => s.includes("indisvalid"))).toBe(false)
    })
  })

  it("completes after the failed statement was commented out", async () => {
    await expect(migrator([none(create, "SELEC 1")]).up()).rejects.toThrow()
    const fixed = none(create, "-- SELEC 1")
    expect(await migrator([fixed]).status()).toMatchObject([{ id: A, status: "failed" }])
    expect(await migrator([fixed]).up()).toEqual([{ id: A, status: "applied" }])
    expect(await migrator([fixed]).status()).toEqual([{ id: A, status: "applied" }])
  })

  it("is modified when a statement that ran was edited", async () => {
    await expect(migrator([none(create, "SELEC 1")]).up()).rejects.toThrow()
    const changed = none("CREATE TABLE mg_x (id int)", "SELECT 1")
    expect(await migrator([changed]).status()).toMatchObject([{ id: A, status: "modified" }])
    await expect(migrator([changed]).up()).rejects.toBeInstanceOf(MigrationChecksumError)
  })
})

describe("what up() refuses before it runs anything", () => {
  beforeEach(async () => {
    await migrator([b]).up()
    log = []
  })
  const ran = () => log.filter((s) => s.startsWith("CREATE"))

  it("a file that was edited after it was applied", async () => {
    const files = [{ name: b.name, sql: `${b.sql}-- edited\n` }, c]
    await expect(migrator(files).up()).rejects.toThrow(
      `checksum mismatch: ${b.name} was edited after it was applied`,
    )
    expect(ran()).toEqual([])
    expect(await migrator(files).status()).toMatchObject([
      { id: B, status: "modified" },
      { id: C, status: "pending" },
    ])
    const crlf = { name: b.name, sql: b.sql.replaceAll("\n", "\r\n") }
    expect(await migrator([crlf]).up()).toEqual([])
  })

  it("a file that is gone", async () => {
    await expect(migrator([c]).up()).rejects.toBeInstanceOf(MigrationHistoryError)
    await expect(migrator([c]).up()).rejects.toThrow(
      `${b.name} was applied and its file is missing`,
    )
    expect(ran()).toEqual([])
    expect(await migrator([c]).status()).toMatchObject([
      { id: B, status: "missing" },
      { id: C, status: "pending" },
    ])
  })

  it("a file older than an applied one, unless allowUnordered", async () => {
    await expect(migrator([a, b, c]).up()).rejects.toThrow(
      `${a.name} is older than ${b.name}, which is already applied; pass --allow-unordered (allowUnordered: true) to apply it`,
    )
    expect(ran()).toEqual([])
    expect(await migrator([a, b, c], { allowUnordered: true }).up()).toEqual([
      { id: A, status: "applied" },
      { id: C, status: "applied" },
    ])
  })

  it("a file that another run overtook while this one waited for the lock", async () => {
    const lock = {
      acquire: (conn: Driver) =>
        conn.execute(
          "INSERT INTO sumak_migrations (id, name, checksum, statements_applied, applied_at) VALUES ($1, $2, 'x', 1, now())",
          ["20261218143009", "20261218143009_other.sql"],
        ),
      release: () => {},
    }
    await expect(migrator([b, c], { lock }).up()).rejects.toThrow(
      `${c.name} is older than 20261218143009_other.sql, which is already applied`,
    )
    expect(ran()).toEqual([])
  })

  it("a file that sumak.sum does not know, before the database is touched", async () => {
    const sum = { name: "sumak.sum", sql: await sumText(await parseFiles([b])) }
    await expect(migrator([b, c, sum]).up()).rejects.toThrow(
      `checksum mismatch: ${c.name} differs from sumak.sum; run sumak migrate hash`,
    )
    expect(log).toEqual([])
    const fresh = { name: "sumak.sum", sql: await sumText(await parseFiles([b, c])) }
    expect(await migrator([b, c, fresh]).up()).toEqual([{ id: C, status: "applied" }])
  })
})

describe("check()", () => {
  it("returns every state with its error, throws for none and writes nothing", async () => {
    await migrator([a, c]).up()
    log = []
    const sum = { name: "sumak.sum", sql: await sumText(await parseFiles([a, c])) }
    const found = await migrator([{ name: a.name, sql: "SELECT 1;" }, b, sum]).check()
    expect(found.map((s) => [s.id, s.status, s.error?.message])).toEqual([
      [A, "modified", `checksum mismatch: ${a.name} was edited after it was applied`],
      [
        B,
        "pending",
        `${b.name} is older than ${c.name}, which is already applied; pass --allow-unordered (allowUnordered: true) to apply it`,
      ],
      [C, "missing", `${c.name} was applied and its file is missing`],
    ])
    expect(log.every((s) => s.startsWith("SELECT"))).toBe(true)
  })

  it("puts a difference to sumak.sum in the entry of the file", async () => {
    const sum = { name: "sumak.sum", sql: await sumText(await parseFiles([a, c])) }
    const found = await migrator([a, b, sum]).check()
    expect(found.map((s) => [s.id, s.status, s.error?.message])).toEqual([
      [A, "pending", undefined],
      [B, "pending", `checksum mismatch: ${b.name} differs from sumak.sum; run sumak migrate hash`],
      [C, "missing", `checksum mismatch: ${c.name} differs from sumak.sum; run sumak migrate hash`],
    ])
  })
})
