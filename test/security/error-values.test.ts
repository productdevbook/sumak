import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { NotFoundError, TooManyRowsError } from "../../src/driver/execute.ts"
import type { Driver } from "../../src/driver/types.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { DbError, SumakError } from "../../src/errors.ts"
import { MigrationStepError, planMigration, runPlan } from "../../src/migrate/runner.ts"
import { validators } from "../../src/plugin/validators.ts"
import { val } from "../../src/query/expression.ts"
import { integer, json, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { validateDataType, validateOperator } from "../../src/utils/security.ts"
import { pgliteDriver } from "../integration/pglite-driver.ts"
import { sharedPglite } from "../integration/shared-pglite.ts"

const SECRET = "s3ntinel-value"

const schema = defineSchema({
  tables: {
    owners: { id: integer().primaryKey() },
    ev: {
      id: integer().primaryKey(),
      email: text().notNull(),
      kind: text(),
      owner: integer(),
      doc: json(),
    },
  },
})

const DDL = [
  "CREATE TABLE owners (id integer PRIMARY KEY)",
  `CREATE TABLE ev (
    id integer PRIMARY KEY,
    email text NOT NULL UNIQUE,
    kind text CHECK (kind IN ('a', 'b')),
    owner integer REFERENCES owners (id),
    doc text
  )`,
]

function open(driver: Driver, dialect: "pg" | "sqlite") {
  return sumak({ dialect: dialect === "pg" ? pgDialect() : sqliteDialect(), schema, driver })
}

type Db = ReturnType<typeof open>

async function failure(run: () => unknown): Promise<Error> {
  try {
    await run()
  } catch (error) {
    return error as Error
  }
  throw new Error("the statement did not fail")
}

/** The message and every own property, without `cause`: the client's error is documented to quote rows. */
function visible(error: Error): string {
  const { cause: _, ...own } = error as Error & { cause?: unknown }
  return `${error.message} ${String(error)} ${JSON.stringify(own)}`
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & { close(): void; exec(sql: string): void }

describe.each(["pg", "sqlite"] as const)("a failed statement on %s", (dialect) => {
  let db: Db
  let close = (): void => {}

  beforeEach(async () => {
    if (dialect === "pg") {
      const pg = await sharedPglite()
      for (const sql of DDL) await pg.exec(sql)
      db = open(pgliteDriver(pg), dialect)
      return
    }
    const raw = new Database(":memory:")
    raw.exec("PRAGMA foreign_keys = ON")
    for (const sql of DDL) raw.exec(sql)
    close = () => raw.close()
    db = open(betterSqlite3Driver(raw), dialect)
  })

  afterEach(() => close())

  it.each<[string, (db: Db) => Promise<unknown>]>([
    [
      "a unique value",
      async (d) => {
        await d.insertInto("ev").values({ id: 1, email: SECRET }).exec()
        await d.insertInto("ev").values({ id: 2, email: SECRET }).exec()
      },
    ],
    ["a check", (d) => d.insertInto("ev").values({ id: 1, email: "a", kind: SECRET }).exec()],
    [
      "a NULL next to it",
      (d) =>
        d
          .insertInto("ev")
          .values({ id: 1, email: null as never, kind: SECRET })
          .exec(),
    ],
    [
      "a foreign key",
      (d) => d.insertInto("ev").values({ id: 1, email: SECRET, owner: 77_123_456 }).exec(),
    ],
    [
      "an update",
      (d) =>
        d.transaction(async (trx) => {
          await trx.insertInto("ev").values({ id: 1, email: "a" }).exec()
          await trx
            .update("ev")
            .set({ kind: SECRET })
            .where(({ ev }) => ev.id.eq(1))
            .exec()
        }),
    ],
  ])("%s", async (_, run) => {
    const error = await failure(() => run(db))
    expect(error).toBeInstanceOf(DbError)
    expect(visible(error)).not.toContain(SECRET)
    expect(visible(error)).not.toContain("77123456")
  })

  it("NotFoundError and TooManyRowsError hold no value and cut the SQL at 200", async () => {
    const none = await failure(() =>
      db
        .selectFrom("ev")
        .select("id", "email", "kind", "owner")
        .where(({ ev }) => ev.email.eq(SECRET))
        .where(({ ev }) => ev.kind.in(["one", "two", "three", "four", "five", "six", "seven"]))
        .where(({ ev }) => ev.owner.in([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]))
        .one(),
    )
    expect(none).toBeInstanceOf(NotFoundError)
    expect(visible(none)).not.toContain(SECRET)
    const { sql } = none as NotFoundError
    expect(sql.length).toBeGreaterThan(200)
    expect(none.message).toBe(
      `.one() found 0 rows for: ${sql.slice(0, 200)}…. Use .first() if the row may be missing.`,
    )

    await db
      .insertInto("ev")
      .values([
        { id: 1, email: SECRET },
        { id: 2, email: `${SECRET}2` },
      ])
      .exec()
    const many = await failure(() =>
      db
        .selectFrom("ev")
        .select("id")
        .where(({ ev }) => ev.email.like(`${SECRET}%`))
        .one(),
    )
    expect(many).toBeInstanceOf(TooManyRowsError)
    expect(visible(many)).not.toContain(SECRET)
  })

  it("MigrationStepError cuts the SQL in its message and keeps it whole in sql", async () => {
    const sql = `SELECT ${Array.from({ length: 80 }, (_, i) => `missing_${i}`).join(", ")} FROM ev`
    const plan = planMigration(db, {}, { later: { id: integer().primaryKey() } })
    const error = await failure(() => runPlan(db, { ...plan, steps: [{ sql, params: [] }] }))
    expect(error).toBeInstanceOf(MigrationStepError)
    expect((error as MigrationStepError).sql).toBe(sql)
    expect(error.message).toContain(`failed: ${sql.slice(0, 200)}…; `)
    expect(error.message).not.toContain("missing_79")
  })
})

describe("a value PostgreSQL cannot read", () => {
  it("is not in the message", async () => {
    const pg = await sharedPglite()
    for (const sql of DDL) await pg.exec(sql)
    const db = open(pgliteDriver(pg), "pg")
    const error = await failure(() =>
      db
        .selectFrom("ev")
        .select(() => ({ n: val(SECRET).cast<number>("integer") }))
        .many(),
    )
    expect(error).toBeInstanceOf(DbError)
    expect((error as DbError).kind).toBe("unknown")
    expect(visible(error)).not.toContain(SECRET)
  })
})

describe("a statement that does not compile", () => {
  const db = sumak({
    dialect: pgDialect(),
    schema,
    plugins: [validators({ ev: true, owners: { id: () => false } })],
  })
  const plain = sumak({ dialect: pgDialect(), schema })

  it.each<[string, () => unknown]>([
    [
      "a value of the wrong type",
      () =>
        db
          .insertInto("ev")
          .values({ id: SECRET as never, email: "a" })
          .toSQL(),
    ],
    [
      "a refused value",
      () =>
        db
          .insertInto("owners")
          .values({ id: SECRET as never })
          .toSQL(),
    ],
    [
      "an object",
      () =>
        plain
          .insertInto("ev")
          .values({ id: 1, email: { password: SECRET } as never })
          .toSQL(),
    ],
    [
      "an array",
      () =>
        plain
          .selectFrom("ev")
          .select("id")
          .where(({ ev }) => ev.email.eq([SECRET] as never))
          .toSQL(),
    ],
    [
      "a symbol",
      () =>
        plain
          .update("ev")
          .set({ email: Symbol(SECRET) as never })
          .allRows()
          .toSQL(),
    ],
  ])("%s", async (_, run) => {
    const error = await failure(run)
    expect(error).toBeInstanceOf(SumakError)
    expect(visible(error)).not.toContain(SECRET)
    expect(error).not.toHaveProperty("value")
  })
})

describe("input a message repeats", () => {
  const long = `x\n${"y".repeat(500)}`
  const shown = `"x\\n${"y".repeat(78)}…"`

  it.each<[string, () => unknown]>([
    ["a data type", () => validateDataType(long)],
    ["an operator", () => validateOperator(long)],
    [
      "a column name",
      () =>
        sumak({ dialect: pgDialect(), schema })
          .selectFrom("ev")
          .select(long as never)
          .toSQL(),
    ],
    ["an option", () => sumak({ dialect: pgDialect(), schema, [long]: true } as never)],
    [
      "a limit",
      () =>
        sumak({ dialect: pgDialect(), schema })
          .selectFrom("ev")
          .select("id")
          .limit(long as never)
          .toSQL(),
    ],
  ])("%s is quoted, on one line and cut at 80 characters", async (_, run) => {
    const { message } = await failure(run)
    expect(message).toContain(shown)
    expect(message).not.toContain("\n")
    expect(message).not.toContain("y".repeat(79))
  })
})
