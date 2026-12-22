import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { CliEnvironment } from "../../src/cli/config.ts"
import { CliError } from "../../src/cli/errors.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { IndexDef } from "../../src/schema/table.ts"
import { defineTable } from "../../src/schema/table.ts"
import { pgliteDriver } from "../integration/pglite-driver.ts"
import { sharedPglite } from "../integration/shared-pglite.ts"
import type { AnySchema } from "./cli-config.ts"
import { migrationsHarness, rejection } from "./migrations-harness.ts"

const h = migrationsHarness(vi)
let pg: PGlite
beforeEach(async () => {
  pg = await sharedPglite()
})

const [B, C, D, E] = ["20261218143001", "20261218143002", "20261218143003", "20261218143004"]
const ONLINE = { safe: true, concurrentIndexes: true }

const config = (schema: AnySchema, migrate: CliEnvironment["migrate"] = {}): CliEnvironment =>
  h.config("pg", schema, () => pgliteDriver(pg), { migrate })

const index: IndexDef = { name: "users_email_idx", columns: ["email"] }
const make = (
  users: Record<string, any> = {},
  indexes: readonly IndexDef[] = [],
  user_id: any = integer(),
) =>
  defineSchema({
    tables: {
      users: defineTable("users", { id: integer().primaryKey(), email: text(), ...users }, {
        indexes,
      } as never),
      posts: { id: integer().primaryKey(), user_id },
    },
  })

describe("sumak migrate generate for steps that commit alone", () => {
  const next = make({ nick: text() }, [index], integer().references("users", "id"))

  it("writes a file for each group, which up applies", async () => {
    await h.generate(config(make(), ONLINE), "first")
    await h.generate(config(next, ONLINE), "next")
    expect(h.stderr).not.toContain("warning:")
    expect(h.files().slice(1)).toEqual([B, C, D, E].map((id) => `${id}_next.sql`))
    expect(h.read(`${B}_next.sql`)).toBe(
      '-- sumak:statement\nALTER TABLE "users" ADD COLUMN "nick" text;\n',
    )
    expect(h.read(`${C}_next.sql`)).toBe(
      '-- sumak:transaction none\n-- sumak:statement\nCREATE INDEX CONCURRENTLY "users_email_idx" ON "users" ("email");\n',
    )
    expect(h.read(`${D}_next.sql`)).toBe(
      '-- sumak:statement\nALTER TABLE "posts" ADD CONSTRAINT "posts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") NOT VALID;\n',
    )
    expect(h.read(`${E}_next.sql`)).toBe(
      '-- sumak:statement\nALTER TABLE "posts" VALIDATE CONSTRAINT "posts_user_id_fkey";\n',
    )

    await h.run(config(next, ONLINE), "up")
    expect(h.stdout).toBe("5 applied\n")
    expect(await h.run(config(next, ONLINE), "check", { against: "live" })).toBe(0)
    const { rows } = await pg.query(
      "SELECT convalidated FROM pg_constraint WHERE conname = 'posts_user_id_fkey'",
    )
    expect(rows).toEqual([{ convalidated: true }])
  })

  it("remembers in the snapshot which index was built concurrently", async () => {
    await h.generate(config(make({}, [{ ...index, concurrently: true }])), "first")
    await h.generate(config(make()), "drop", { "allow-destructive": true })
    expect(h.read(`${B}_drop.sql`)).toMatch(
      /^-- sumak:transaction none\n.*\nDROP INDEX CONCURRENTLY IF EXISTS "users_email_idx";\n$/,
    )
  })

  it("prints the findings, and --fail-on warning writes nothing", async () => {
    await h.generate(config(make()), "first")
    const refused = await rejection(h.generate(config(next), "next", { "fail-on": "warning" }))
    expect(refused).toBeInstanceOf(CliError)
    expect(refused.message).toContain("nothing was written")
    expect(h.stderr).toContain("warning: index-not-concurrent: ")
    expect(h.files()).toHaveLength(1)
    expect(h.snapshots()).toHaveLength(1)

    await h.generate(config(next), "next")
    expect(h.stderr).toContain("warning: fk-not-valid: ")
    expect(h.files()).toHaveLength(2)
    await h.generate(
      config(make({ nick: text(), age: integer() }, [index], integer().references("users", "id"))),
      "age",
      {
        "fail-on": "warning",
      },
    )
    expect(h.files()).toHaveLength(3)
  })
})

describe("sumak migrate verify counts the rows a generated file fails on", () => {
  const required = make({ email: text().notNull() })
  const unique = make({}, [{ ...index, unique: true }])
  const verify = (schema: AnySchema, migrate?: CliEnvironment["migrate"]) =>
    h.run(config(schema, migrate), "verify")

  beforeEach(async () => {
    await h.generate(config(make()), "first")
    await h.run(config(make()), "up")
    await pg.exec("INSERT INTO users VALUES (1, NULL), (2, 'same'), (3, 'same')")
  })

  it.each([
    ["the plain form", {}],
    ["the files of safe: true", ONLINE],
  ])("a NULL under NOT NULL, in %s", async (_, migrate) => {
    await h.generate(config(required, migrate), "next")
    expect(await verify(required, migrate)).toBe(1)
    expect(h.stdout).toBe("")
    expect(h.stderr).toBe(
      `error: ${B}_next.sql: cannot make users.email NOT NULL: 1 row has a NULL in it. Nothing was changed; fill it first.\n`,
    )

    await pg.exec("UPDATE users SET email = 'x' WHERE email IS NULL")
    expect(await verify(required, migrate)).toBe(0)
    await h.run(config(required, migrate), "up")
    expect(await h.run(config(required, migrate), "check", { against: "live" })).toBe(0)
  })

  it("duplicates in a file it cannot rehearse", async () => {
    await h.generate(config(unique, ONLINE), "next")
    expect(await verify(unique, ONLINE)).toBe(1)
    expect(h.stderr).toBe(
      `error: ${B}_next.sql: cannot add a unique key on users.email: 1 value occurs in more than one row. Nothing was changed; remove the duplicates first.\n`,
    )

    await pg.exec("DELETE FROM users WHERE id = 3")
    expect(await verify(unique, ONLINE)).toBe(0)
    expect(h.stdout).toBe("0 rehearsed\n")
    expect(h.stderr).toBe(`not rehearsed: ${B}_next.sql\n`)
  })

  it("with what the pending files before it do", async () => {
    h.write(`${B}_fill.sql`, "UPDATE users SET email = 'x' WHERE email IS NULL;\n")
    await h.run(config(make()), "hash")
    await h.generate(config(required), "next")
    expect(await verify(required)).toBe(0)
    expect(h.stdout).toBe("2 rehearsed\n")
  })

  it("not for a file that was edited, which only running can tell", async () => {
    await h.generate(config(required), "next")
    const written = h.read(`${B}_next.sql`)
    h.write(
      `${B}_next.sql`,
      `-- sumak:statement\nUPDATE users SET email = 'x' WHERE email IS NULL;\n${written}`,
    )
    await h.run(config(required), "hash")
    expect(await verify(required)).toBe(0)
    expect(h.stdout).toBe("1 rehearsed\n")

    h.write(`${B}_next.sql`, `-- sumak:statement\nSELECT 1;\n${written}`)
    await h.run(config(required), "hash")
    expect(await verify(required)).toBe(1)
    expect(h.stderr).toContain(`error: step 2/2 of ${B}_next.sql failed: `)
  })
})
