import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver } from "../../src/driver/types.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { applyMigration, MigrationStepError, planMigration } from "../../src/migrate/runner.ts"
import type { MigrationOptions } from "../../src/migrate/runner.ts"
import { ColumnBuilder, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver, pgliteStatements } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite

beforeEach(async () => {
  pg = await sharedPglite()
}, 60_000)

const make = (values: [string, ...string[]], first: string, extra: object = {}) => {
  const mood = namedEnum("mood", values)
  return defineSchema({
    tables: {
      em_users: {
        id: serial().primaryKey(),
        feeling: mood.column().notNull().defaultTo(first),
        note: text(),
        ...extra,
      },
    },
    enums: [mood],
  })
}

let recorded: string[] = []
const recording = (inner: Driver): Driver => ({
  ...inner,
  query(text, params, options) {
    recorded.push(text)
    return inner.query(text, params, options)
  },
  execute(text, params, options) {
    recorded.push(text)
    return inner.execute(text, params, options)
  },
})

const push = async (schema: ReturnType<typeof make>, opts: MigrationOptions = {}) => {
  const db = sumak({ dialect: pgDialect(), schema, driver: recording(pgliteStatements(pg)) })
  const live = await readLiveSchema(db, schema)
  recorded = []
  await applyMigration(db, live.before, schema, opts)
  const ran = [...recorded]
  const again = await readLiveSchema(db, schema)
  expect(planMigration(db, again.before, schema, opts).steps).toEqual([])
  return ran
}

const rows = async () =>
  (await pg.query("SELECT id, feeling::text AS feeling FROM em_users ORDER BY id")).rows

describe("a new enum value on a live PostgreSQL database", () => {
  it("is added and used as a default in one plan", async () => {
    await push(make(["sad", "ok"], "ok"))
    const ran = await push(make(["sad", "ok", "happy"], "happy"))
    await pg.query("INSERT INTO em_users DEFAULT VALUES")
    expect(await rows()).toEqual([{ id: 1, feeling: "happy" }])

    const at = (text: string): number => ran.findIndex((s) => s.startsWith(text))
    expect(at("SELECT pg_try_advisory_lock")).toBe(0)
    expect(at("COMMIT")).toBeGreaterThan(at("ALTER TYPE"))
    expect(at("COMMIT")).toBeLessThan(at("ALTER TABLE"))
    expect(ran.at(-1)).toContain("pg_advisory_unlock")
  })

  it("stays when a later step fails, and the error lists it", async () => {
    await push(make(["sad", "ok"], "ok"))
    const before = make(["sad", "ok"], "ok")
    const after = make(["sad", "ok", "happy"], "happy", { more: text().check("nope > 1") })
    const db = sumak({ dialect: pgDialect(), schema: after, driver: pgliteDriver(pg) })
    const error = (await applyMigration(db, before, after).catch(
      (e: unknown) => e,
    )) as MigrationStepError
    expect(error).toBeInstanceOf(MigrationStepError)
    expect(error.applied).toEqual([`ALTER TYPE "mood" ADD VALUE 'happy'`])
    expect(error.message).toContain("1 earlier statement stays applied")
    const labels = await pg.query("SELECT 'happy'::mood::text AS m")
    expect(labels.rows).toEqual([{ m: "happy" }])
    await pg.query("INSERT INTO em_users DEFAULT VALUES")
    expect(await rows()).toEqual([{ id: 1, feeling: "ok" }])
  })
})

describe("enumRebuild on a live PostgreSQL database", () => {
  const opts = { enumRebuild: true, allowDestructive: true }

  it("removes and reorders values, keeps the rows and the default", async () => {
    await push(make(["sad", "ok", "happy"], "ok"))
    await pg.query("INSERT INTO em_users (feeling) VALUES ('happy'), ('ok')")
    const ran = await push(make(["happy", "ok"], "ok"), opts)
    expect(ran.filter((s) => s === "BEGIN" || s === "COMMIT")).toEqual(["BEGIN", "COMMIT"])
    await pg.query("INSERT INTO em_users DEFAULT VALUES")
    expect(await rows()).toEqual([
      { id: 1, feeling: "happy" },
      { id: 2, feeling: "ok" },
      { id: 3, feeling: "ok" },
    ])
    expect(
      (await pg.query("SELECT unnest(enum_range(NULL::mood))::text AS v")).rows.map(
        (r) => (r as { v: string }).v,
      ),
    ).toEqual(["happy", "ok"])
    expect((await pg.query("SELECT typname FROM pg_type WHERE typname LIKE 'mood%'")).rows).toEqual(
      [{ typname: "mood" }],
    )
  })

  it("rolls everything back when a row holds a removed value", async () => {
    await push(make(["sad", "ok"], "ok"))
    await pg.query("INSERT INTO em_users (feeling) VALUES ('sad')")
    await expect(push(make(["ok"], "ok"), opts)).rejects.toThrow(MigrationStepError)
    expect(await rows()).toEqual([{ id: 1, feeling: "sad" }])
    await pg.query("INSERT INTO em_users DEFAULT VALUES")
  })

  it("casts the elements of an array column", async () => {
    const table = (values: [string, ...string[]]) => {
      const mood = namedEnum("mood", values)
      return defineSchema({
        tables: { em_tags: { id: serial().primaryKey(), moods: new ColumnBuilder("mood[]") } },
        enums: [mood],
      })
    }
    await push(table(["a", "b"]) as never)
    await pg.query("INSERT INTO em_tags (moods) VALUES ('{b,b}')")
    await push(table(["b"]) as never, opts)
    expect((await pg.query("SELECT moods::text AS moods FROM em_tags")).rows).toEqual([
      { moods: "{b,b}" },
    ])
  })
})
