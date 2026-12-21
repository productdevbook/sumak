import { describe, expect, it, vi } from "vitest"

import { placeholder } from "../../src/builder/compiled.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { NotFoundError, TooManyRowsError } from "../../src/driver/execute.ts"
import type { Driver } from "../../src/driver/types.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { integer, serial, text } from "../../src/schema/index.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`http ${status}`)
  }
}

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull(), age: integer() },
  },
})

function driverOf(rows: Record<string, unknown>[], fail?: Error): Driver {
  return mockDriver("pg", {
    async query() {
      if (fail) throw fail
      return rows
    },
    async execute() {
      return { affected: rows.length }
    },
  })
}

const open = (rows: Record<string, unknown>[], fail?: Error) =>
  sumak({ dialect: pgDialect(), driver: driverOf(rows, fail), schema })

describe(".one({ error })", () => {
  it("throws what the callback returns when no row is found", async () => {
    const error = vi.fn(
      ({ rowCount }: { rowCount: number }) => new HttpError(rowCount === 0 ? 404 : 500),
    )
    const run = open([])
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.eq(7))
      .one({ error })

    await expect(run).rejects.toBeInstanceOf(HttpError)
    await expect(run).rejects.toMatchObject({ status: 404 })
    expect(error).toHaveBeenCalledWith({
      rowCount: 0,
      sql: 'SELECT "id" FROM "users" WHERE ("id" = $1) LIMIT $2',
    })
  })

  it("is called with the row count when more than one row came back", async () => {
    const error = vi.fn(() => new HttpError(409))
    await expect(
      open([{ id: 1 }, { id: 2 }])
        .selectFrom("users")
        .select("id")
        .one({ error }),
    ).rejects.toMatchObject({
      status: 409,
    })
    expect(error).toHaveBeenCalledWith({ rowCount: 2, sql: 'SELECT "id" FROM "users" LIMIT $1' })
  })

  it("throws a value that is not an Error as it is", async () => {
    await expect(
      open([])
        .selectFrom("users")
        .select("id")
        .one({ error: () => "gone" }),
    ).rejects.toBe("gone")
  })

  it("is not called when exactly one row came back", async () => {
    const error = vi.fn(() => new HttpError(404))
    expect(
      await open([{ id: 1 }])
        .selectFrom("users")
        .select("id")
        .one({ error }),
    ).toEqual({ id: 1 })
    expect(error).not.toHaveBeenCalled()
  })

  it("is not called when the statement itself fails", async () => {
    const boom = new Error("connection reset")
    const error = vi.fn(() => new HttpError(404))
    await expect(
      open([], boom).selectFrom("users").select("id").one({ error }),
    ).rejects.toMatchObject({ name: "DbError", cause: boom })
    expect(error).not.toHaveBeenCalled()
  })

  it("lets an exception of the callback itself propagate", async () => {
    const bug = new Error("callback bug")
    await expect(
      open([])
        .selectFrom("users")
        .select("id")
        .one({
          error: () => {
            throw bug
          },
        }),
    ).rejects.toBe(bug)
  })

  it("keeps the default errors when no callback is given", async () => {
    await expect(open([]).selectFrom("users").select("id").one()).rejects.toBeInstanceOf(
      NotFoundError,
    )
    await expect(
      open([{ id: 1 }, { id: 2 }])
        .selectFrom("users")
        .select("id")
        .one(),
    ).rejects.toBeInstanceOf(TooManyRowsError)
  })

  it("does not forward the callback to the driver", async () => {
    const seen: unknown[] = []
    const driver: Driver = mockDriver("pg", {
      async query(_sql, _params, options) {
        seen.push(options)
        return [{ id: 1 }]
      },
      async execute() {
        return { affected: 0 }
      },
    })
    const signal = new AbortController().signal
    await sumak({ dialect: pgDialect(), driver, schema })
      .selectFrom("users")
      .select("id")
      .one({ signal, error: () => new HttpError(404) })
    expect(seen).toEqual([{ signal }])
  })

  it("works on a write with returning", async () => {
    await expect(
      open([])
        .update("users")
        .set({ name: "x" })
        .where(({ users }) => users.id.eq(1))
        .returning("id")
        .one({ error: () => new HttpError(404) }),
    ).rejects.toMatchObject({ status: 404 })
  })

  it("works on compiled queries", async () => {
    const compiled = open([])
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.name.eq(placeholder("name")))
      .toCompiled<{ name: string }>()

    await expect(
      compiled.one(
        { name: "nobody" },
        { error: ({ rowCount }) => new HttpError(rowCount === 0 ? 404 : 500) },
      ),
    ).rejects.toMatchObject({ status: 404 })
    await expect(compiled.one({ name: "nobody" })).rejects.toBeInstanceOf(NotFoundError)
  })
})
